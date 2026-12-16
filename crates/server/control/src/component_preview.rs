//! Public gallery data. This endpoint cannot access accounts, workspaces or a database.
use axum::{Json, extract::RawQuery, http::StatusCode};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Filters {
    page: Option<i64>,
    size: Option<i64>,
    status: String,
    q: String,
    sort: String,
}

pub(super) async fn read(RawQuery(raw): RawQuery) -> Result<Json<Value>, StatusCode> {
    let invalid = StatusCode::BAD_REQUEST;
    let f: Filters =
        serde_urlencoded::from_str(raw.as_deref().unwrap_or("")).map_err(|_| invalid)?;
    let (page, size) = super::collection::pagination(f.page, Some(f.size.unwrap_or(25)), &f.q)
        .map_err(|_| invalid)?;
    if !matches!(f.status.as_str(), "" | "READY" | "PAUSED")
        || !matches!(f.sort.as_str(), "" | "status:asc" | "status:desc")
    {
        return Err(invalid);
    }
    let names = [
        ("Checkout", "结账流程"),
        ("Synchronization", "数据同步"),
        ("Notification delivery", "消息投递"),
        ("Refund", "退款流程"),
        ("Order search", "订单查询"),
        ("Inventory", "库存检查"),
    ];
    let q = f.q.trim().to_lowercase();
    let mut rows = Vec::new();
    for n in 1..=36 {
        let (en, zh) = names[(n - 1) % names.len()];
        let status = if n % 2 == 1 { "READY" } else { "PAUSED" };
        let id = format!("DEMO-{n:02}");
        let name = format!("{en} {n:02}");
        let localized = format!("{zh} {n:02}");
        if (f.status.is_empty() || status == f.status)
            && [&id, &name, &localized]
                .iter()
                .any(|s| s.to_lowercase().contains(&q))
        {
            rows.push((
                status,
                json!({"id":id,"name":name,"nameZh":localized,"status":status}),
            ));
        }
    }
    if !f.sort.is_empty() {
        rows.sort_by_key(|(status, _)| (*status == "READY") == (f.sort == "status:asc"));
    }
    let count = rows.len() as i64;
    let items = rows
        .into_iter()
        .skip(((page - 1) * size) as usize)
        .take(size as usize)
        .map(|(_, v)| v)
        .collect();
    Ok(Json(
        json!({"data":super::collection::envelope(items,page,size,count)}),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn gallery_filters_and_sorts_before_paging() {
        for q in [
            "page=0",
            "size=101",
            "page=1&page=2",
            "sort=name:asc",
            "status=OTHER",
            "workspace=x",
        ] {
            assert_eq!(
                read(RawQuery(Some(q.to_owned()))).await.unwrap_err(),
                StatusCode::BAD_REQUEST
            );
        }
        for (q, expected) in [
            ("sort=status:asc&size=2&page=2", "DEMO-06"),
            ("q=消息&status=READY&size=5&page=2", "DEMO-33"),
            ("sort=status:desc&size=1", "DEMO-01"),
        ] {
            let data = read(RawQuery(Some(q.to_owned()))).await.unwrap().0;
            assert_eq!(data["data"]["items"][0]["id"], expected);
        }
    }
}
