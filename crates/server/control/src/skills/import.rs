//! Verify every member before publishing any skill. Each version owns only its
//! own immutable bytes, including when object storage is enabled.
use super::*;

struct Member {
    code: String,
    name: String,
    version: String,
    bytes: Vec<u8>,
    hash: Vec<u8>,
    manifest: Value,
    scripted: bool,
}

fn prepare(upload: Upload) -> Result<(Vec<Member>, String, i64)> {
    let Upload {
        code,
        name,
        description,
        revision,
        format,
        content,
    } = upload;
    checked(
        (0..=9007199254740990).contains(&revision)
            && code_valid(&code)
            && !name.trim().is_empty()
            && name.chars().count() <= 160
            && description.chars().count() <= 1000
            && content.len() <= 13981016,
        INVALID,
    )?;
    let bytes = STANDARD.decode(content).map_err(|_| INVALID)?;
    let collection = if format == "ZIP" {
        package::collection(&bytes)?
    } else {
        None
    };
    let mut members = Vec::new();
    let mut codes = BTreeSet::new();
    let mut add = |code: String, name: String, bytes: Vec<u8>| -> Result<()> {
        checked(
            code_valid(&code) && name.chars().count() <= 160 && codes.insert(code.clone()),
            Fault(422, "SKILL_COLLECTION_PREFIX"),
        )?;
        let pkg = package::decode(&format, &bytes)?;
        members.push(Member {
            code,
            name,
            version: id(),
            hash: digest(&bytes),
            bytes,
            manifest: pkg.manifest,
            scripted: pkg.scripted,
        });
        Ok(())
    };
    if let Some(group) = collection {
        checked(revision == 0, Fault(422, "SKILL_COLLECTION_NEW_ONLY"))?;
        for (slug, data) in group {
            let suffix = slug.replace('-', "_").to_ascii_uppercase();
            add(
                format!("{code}_{suffix}"),
                format!("{} · {slug}", name.trim()),
                data,
            )?;
        }
    } else {
        add(code, name.trim().to_string(), bytes)?;
    }
    Ok((members, description, revision))
}

pub(super) async fn save(r: &Request<'_>, user: i64, upload: Upload) -> Result<Response> {
    let (mut members, description, revision) = package::bounded(move || prepare(upload)).await?;
    let s3 = bucket(&r.app.store);
    let mut staged = Vec::new();
    let prepared = async {
        if s3 {
            // No network operations while holding database locks.
            let mut tx = r.app.pool.begin().await?;
            checked(auth::actor(&mut tx, r).await? == user, FORBIDDEN)?;
            for member in &members {
                owner(&mut tx,user,&member.code,revision).await?;
            }
            tx.commit().await?;
            for member in &mut members {
                let key = object(&member.version);
                staged.push(key.clone());
                r.app.store.put(&key,&member.bytes).await?;
                member.manifest["packageBytes"] = json!(member.bytes.len());
            }
        }
        let mut tx = r.app.pool.begin().await?;
        checked(auth::actor(&mut tx, r).await? == user, FORBIDDEN)?;
        for member in &members {
            let sid = if let Some(pk) = owner(&mut tx,user,&member.code,revision).await? {
                pk
            } else {
                query("INSERT INTO veriq_skills(public_id,code,created_by,updated_by) VALUES(?,?,?,?)")
                    .bind(id()).bind(&member.code).bind(user).bind(user)
                    .execute(&mut *tx).await?.last_insert_id() as i64
            };
            query("INSERT INTO veriq_skill_versions(skill_id,public_id,revision,name,description,manifest,\
                    storage_kind,content,content_hash,scripted,created_by,updated_by) VALUES(?,?,?,?,?,?,?,?,?,\
                    ?,?,?)")
                .bind(sid).bind(&member.version).bind(revision+1).bind(&member.name).bind(&description)
                .bind(&member.manifest).bind(if s3{"S3"}else{"MYSQL"}).bind((!s3).then_some(member.bytes.as_slice()))
                .bind(&member.hash).bind(member.scripted).bind(user).bind(user).execute(&mut *tx).await?;
        }
        Ok::<_, Fault>(tx)
    }.await;
    let tx = match prepared {
        Ok(tx) => tx,
        Err(err) => {
            for key in staged {
                if r.app.store.remove_object(&key).await.is_err() {
                    tracing::warn!(target:"veriq",event="skill.staged_cleanup_failed",object=key);
                }
            }
            return Err(err);
        }
    };
    // Do not remove objects after an ambiguous commit.
    tx.commit().await?;
    if members.len() == 1 {
        return Ok(response(
            json!({"versionId":members[0].version,"revision":revision+1}),
        ));
    }
    let items: Vec<_> = members
        .iter()
        .map(|m| json!({"versionId":m.version,"code":m.code,"revision":1}))
        .collect();
    Ok(response(json!({"imported":items.len(),"items":items})))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Cursor, Write};

    fn upload(items: &[&str], link: Option<&str>) -> Upload {
        let mut w = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default();
        for path in items {
            w.start_file(*path, options).unwrap();
            let data = if path.to_ascii_lowercase().ends_with(".svg") {
                br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"/>"#.as_slice()
            } else {
                path.as_bytes()
            };
            w.write_all(data).unwrap();
        }
        if let Some(path) = link {
            w.add_symlink(path, "irrelevant", options).unwrap();
        }
        Upload {
            code: "DEMO".into(),
            name: "Demo".into(),
            description: String::new(),
            format: "ZIP".into(),
            revision: 0,
            content: STANDARD.encode(w.finish().unwrap().into_inner()),
        }
    }

    #[test]
    fn single_skill_keeps_svg_as_an_image_without_changing_script_approval() {
        let mut files = vec!["repo-review/SKILL.md", "repo-review/assets/icon.SVG"];
        let (members, _, _) = prepare(upload(&files, None)).unwrap();
        assert!(!members[0].scripted);
        let icon = &members[0].manifest["files"][1];
        assert_eq!(icon["path"], "assets/icon.SVG");
        assert_eq!(icon["script"], false);
        files.push("repo-review/scripts/check.py");
        assert!(prepare(upload(&files, None)).unwrap().0[0].scripted);
        files.push("repo-review/assets/icon.svg.exe");
        assert!(prepare(upload(&files, None)).is_err());
    }

    #[test]
    fn repository_import_repackages_only_per_skill_documents() {
        let (members, _, _) = prepare(upload(
            &[
                "release/.github/workflows/build.yml",
                "release/hooks/start.sh",
                "release/README.md",
                "release/skills/one/SKILL.md",
                "release/skills/one/assets/icon.svg",
                "release/skills/one/scripts/init.js",
                "release/skills/one/references/details.md",
                "release/skills/two-part/SKILL.md",
                "release/skills/two-part/scripts/test.md",
                "release/skills/two-part/file.cjs",
            ],
            Some("release/AGENTS.md"),
        ))
        .unwrap();
        assert_eq!(members.len(), 2);
        assert_eq!(members[0].code, "DEMO_ONE");
        assert_eq!(members[1].code, "DEMO_TWO_PART");
        for (i, member) in members.iter().enumerate() {
            assert!(!member.scripted);
            let parsed = package::decode("ZIP", &member.bytes).unwrap();
            assert_eq!(parsed.manifest, member.manifest);
            assert_eq!(parsed.files.len(), 2 - i);
            assert_eq!(parsed.files.contains_key("references/details.md"), i == 0);
            assert!(parsed.files.contains_key("SKILL.md"));
        }
    }

    #[test]
    fn reject_mixed_roots_links_traversal_conflicts_and_revision_replacement() {
        let roots = ["skills/one/SKILL.md", "skills/two-part/SKILL.md"];
        for extra in [
            "SKILL.md",
            "second/skills/third/SKILL.md",
            "skills/two_part/SKILL.md",
            "skills/one/../two-part/other.md",
            "skills/one/nested/SKILL.md",
            "skills/one/skill.md",
            "skills/one/.env",
            "skills/one/a\\bad.md",
        ] {
            assert!(
                prepare(upload(&[roots[0], roots[1], extra], None)).is_err(),
                "{extra}"
            );
        }
        assert!(prepare(upload(&roots, Some("skills/one/reference.md"))).is_err());
        let mut new_version = upload(&roots, None);
        new_version.revision = 1;
        assert!(prepare(new_version).is_err());
        let paths: Vec<_> = (0..33)
            .map(|n| format!("skills/test-{n}/SKILL.md"))
            .collect();
        assert!(
            prepare(upload(
                &paths.iter().map(String::as_str).collect::<Vec<_>>(),
                None
            ))
            .is_err()
        );
    }
}
