//! Check console list, matrix and proposal inputs before a database lookup or execution.
use super::*;
use veriq_assets::execution::files::MAX_FILES;

fn filters(query: &str) -> Filter {
    serde_urlencoded::from_str(query).unwrap()
}

fn invalid<T>(result: Result<T>) {
    assert!(matches!(result, Err(Fault(422, "INVALID_INPUT"))));
}

#[test]
fn plan_order_preserves_user_priority_and_adds_the_stable_row_key_last() {
    let query = "page=1000000&size=100&sort=policy:desc,createdAt:asc,archived:asc,revision:desc";
    assert_eq!(
        fields(&filters(query), false).unwrap(),
        (
            1_000_000,
            100,
            "cp.overlap_policy desc,p.created_at asc,p.deleted asc,p.revision desc,p.id DESC"
                .to_owned()
        )
    );
    let no_sort = filters("");
    assert_eq!(fields(&no_sort, false).unwrap().2, "p.id DESC");
    assert_eq!(fields(&no_sort, true).unwrap().2, "");
    // Matrix preview preserves suite ordering unless the caller explicitly sorts entries.
    assert_eq!(
        fields(&filters("sort=entry:desc"), true).unwrap().2,
        "entry desc"
    );
    assert_eq!(
        fields(&filters("sort=entry:asc"), true).unwrap().2,
        "entry asc"
    );
    invalid(fields(&filters("sort=revision:desc"), true));
    invalid(fields(&filters("sort=entry:asc"), false));
}

#[test]
fn malformed_sort_terms_cannot_expand_the_plan_projection_or_repeat_a_key() {
    for sort in [
        "revision",
        "revision:DESC",
        "revision:",
        "revision:asc,revision:desc",
        "createdAt:asc,",
        "name:asc",
        "p.id:desc",
        "archived:asc:desc",
        "policy:desc extra",
    ] {
        invalid(fields(
            &Filter {
                sort: sort.to_owned(),
                ..Default::default()
            },
            false,
        ));
    }
    for malformed in [
        "page=1&page=2",
        "size=1&size=2",
        "sort=revision:asc&sort=createdAt:asc",
        "page=1.5",
        "archived=1",
        "suiteResourceId=missing",
        "workspaceId=other",
    ] {
        assert!(
            serde_urlencoded::from_str::<Filter>(malformed).is_err(),
            "{malformed}"
        );
    }
}

#[test]
fn query_budget_is_in_bytes_and_page_limits_apply_to_both_views() {
    for matrix in [false, true] {
        for query in [
            "page=0",
            "page=-1",
            "page=1000001",
            "size=0",
            "size=-1",
            "size=101",
        ] {
            invalid(fields(&filters(query), matrix));
        }
        let (page, size, _) = fields(&filters("page=1&size=1"), matrix).unwrap();
        assert_eq!((page, size), (1, 1));
    }
    let mut filter = Filter {
        q: "é".repeat(256),
        ..Default::default()
    };
    fields(&filter, false).unwrap();
    filter.q.push('x');
    invalid(fields(&filter, false));
    for policy in ["SKIP", "QUEUE", "REJECT"] {
        fields(&filters(&format!("overlapPolicy={policy}")), false).unwrap();
    }
    for policy in ["skip", "RETRY", ""] {
        invalid(fields(&filters(&format!("overlapPolicy={policy}")), false));
    }
}

fn trigger(body: Value) -> Result<std::collections::BTreeMap<Uuid, Uuid>> {
    parse::<Trigger>(&serde_json::to_vec(&body).unwrap())?.files()
}

#[test]
fn file_slot_mapping_is_order_independent_and_bounded_before_deduplication() {
    let mut pairs: Vec<_> = (1..=MAX_FILES).map(|n| {
        json!({"defaultId":Uuid::from_u128(n as u128),"versionId":Uuid::from_u128(100+n as u128)})
    }).collect();
    let input = |pairs: &[Value]| json!({"revision":1,"fileOverrides":pairs});
    let result = trigger(input(&pairs)).unwrap();
    assert_eq!(result.len(), MAX_FILES);
    for n in 1..=MAX_FILES {
        assert_eq!(
            result[&Uuid::from_u128(n as u128)],
            Uuid::from_u128(100 + n as u128)
        );
    }
    pairs.reverse();
    assert_eq!(trigger(input(&pairs)).unwrap(), result);
    pairs.push(json!({"defaultId":Uuid::from_u128(999),"versionId":Uuid::from_u128(1000)}));
    invalid(trigger(input(&pairs)));
}

#[test]
fn file_substitution_rejects_ambiguous_slots_and_explicit_null_revision() {
    let slot = Uuid::from_u128(1);
    let change =
        |id: Uuid, version: u128| json!({"defaultId":id,"versionId":Uuid::from_u128(version)});
    for input in [
        json!({"revision":1,"fileOverrides":[change(slot,2),change(slot,3)]}),
        json!({"revision":1,"fileOverrides":[change(Uuid::nil(),2)]}),
        json!({"revision":null}),
        json!({"revision":-1}),
        json!({"revision":1,"fileOverrides":null}),
        json!({"revision":"1"}),
        json!({"revision":1,"runId":slot}),
    ] {
        invalid(trigger(input));
    }
    assert!(trigger(json!({"revision":i64::MAX})).unwrap().is_empty());
}

fn proposal() -> Value {
    json!({
        "type":"SAVE_PLAN",
        "plan":{
            "name":"nightly", "suiteVersionId":Uuid::from_u128(1), "environmentVersionId":Uuid::from_u128(2),
            "runtimeIds":[Uuid::from_u128(3)],"browsers":["chromium"],"roleKeys":["owner"],
            "overlapPolicy":"QUEUE","maxCaseRetries":1,"variables":{"order":42}
        }
    })
}

#[test]
fn a_new_plan_keeps_runtime_selection_but_cannot_supply_a_revision_or_receipt() {
    let mut input = proposal();
    input["plan"]["name"] = json!("界".repeat(200));
    for policy in ["SKIP", "QUEUE", "REJECT"] {
        input["plan"]["overlapPolicy"] = json!(policy);
        let PlanAction::Save {
            plan_id: None,
            plan,
        } = plan_action(&input).unwrap()
        else {
            panic!("creation became an update")
        };
        assert_eq!(plan, input["plan"]);
    }
    for (key, value) in [
        ("name", json!("界".repeat(201))),
        ("name", json!("  ")),
        ("revision", json!(1)),
        ("revision", Value::Null),
        ("runtimeIds", json!([])),
        ("roleKeys", json!([])),
        ("browsers", json!([])),
        ("overlapPolicy", json!("ALWAYS")),
        ("maxCaseRetries", json!(2)),
        ("maxCaseRetries", json!(-1)),
        ("variables", json!([])),
        ("suiteVersionId", json!("invalid")),
        ("runId", json!(Uuid::from_u128(5))),
    ] {
        let mut bad = proposal();
        bad["plan"][key] = value;
        invalid(plan_action(&bad));
    }
}

#[test]
fn routing_a_proposal_does_not_confirm_the_revision_or_allow_server_owned_fields() {
    let id = Uuid::from_u128(4);
    let rename =
        json!({"type":"SAVE_PLAN","planId":id,"plan":{"revision":2,"name":"界".repeat(200)}});
    assert!(matches!(plan_action(&rename),Ok(PlanAction::Save {plan_id:Some(key),..}) if key==id));
    let start = json!({"type":"TRIGGER_PLAN","planId":id,"planRevision":2});
    assert!(
        matches!(plan_action(&start),Ok(PlanAction::Trigger {plan_id,plan_revision:2}) if plan_id==id)
    );
    for bad in [
        json!({"type":"SAVE_PLAN","planId":null,"plan":proposal()["plan"]}),
        json!({"type":"SAVE_PLAN","planId":id,"plan":{"revision":0,"name":"new"}}),
        json!({"type":"SAVE_PLAN","planId":id,"plan":{"revision":1,"name":"界".repeat(201)}}),
        json!({"type":"TRIGGER_PLAN","planId":id,"planRevision":-1}),
        json!({"type":"TRIGGER_PLAN","planId":id,"planRevision":"2"}),
        json!({"type":"TRIGGER_PLAN","planId":id,"planRevision":2,"decision":"START"}),
    ] {
        assert!(plan_proposal(&bad));
        invalid(plan_action(&bad));
    }
    for other in [json!({"type":"DELETE_PLAN"}), json!({"type":2}), json!({})] {
        assert!(!plan_proposal(&other));
        invalid(plan_action(&other));
    }
}
