const TABLE: &str = "CREATE TABLE _laravel_d1_totals (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    total INTEGER NOT NULL CHECK(total >= 0),
    invalid INTEGER NOT NULL CHECK(invalid BETWEEN 0 AND total),
    matched INTEGER NOT NULL CHECK(matched BETWEEN 0 AND total),
    bad INTEGER NOT NULL CHECK(bad BETWEEN 0 AND min(invalid, matched))
) STRICT";

pub(crate) fn definitions(table: &str, key: &str, column: &str, minimum: i32) -> [String; 4] {
    let trigger = |event: &str, changes: &[(&str, &str)]| {
        let mut total = "total".to_owned();
        let mut invalid = "invalid".to_owned();
        let mut matched = "matched".to_owned();
        let mut bad = "bad".to_owned();
        for (row, sign) in changes {
            let non_text = format!("(typeof({row}.`{}`) <> 'text')", key);
            let included = format!("coalesce({row}.`{}` >= {}, 0)", column, minimum);
            total.push_str(&format!(" {sign} 1"));
            invalid.push_str(&format!(" {sign} {non_text}"));
            matched.push_str(&format!(" {sign} {included}"));
            bad.push_str(&format!(" {sign} ({non_text} AND {included})"));
        }
        format!(
            "CREATE TRIGGER _laravel_d1_{event} AFTER {event} ON `{table}` BEGIN
                 UPDATE _laravel_d1_totals SET total = {total}, invalid = {invalid},
                 matched = {matched}, bad = {bad} WHERE singleton = 1;
                 SELECT RAISE(ABORT, 'Missing totals') WHERE changes() <> 1; END"
        )
    };
    let add = ("NEW", "+");
    let remove = ("OLD", "-");
    [
        TABLE.into(),
        trigger("insert", &[add]),
        trigger("delete", &[remove]),
        trigger("update", &[remove, add]),
    ]
}
