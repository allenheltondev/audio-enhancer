use serde::Deserialize;
use std::{env, fs, path::PathBuf};
use studio_contracts::{MediaFacts, ProcessingProfile};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FixtureManifest { schema_version: String, fixtures: Vec<FixtureEntry> }
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FixtureEntry { kind: String, path: String }

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let root = PathBuf::from(env::args().nth(1).unwrap_or_else(|| "fixtures/contracts/v1".into()));
    let manifest: FixtureManifest = serde_json::from_str(&fs::read_to_string(root.join("fixture-manifest.json"))?)?;
    if manifest.schema_version != "studio-contract-fixtures/1" { return Err("unsupported fixture manifest".into()); }
    let mut validated = Vec::new();
    for fixture in manifest.fixtures {
        let source = fs::read_to_string(root.join(&fixture.path))?;
        match fixture.kind.as_str() {
            "processing-profile" => serde_json::from_str::<ProcessingProfile>(&source)?.validate()?,
            "media-facts" => serde_json::from_str::<MediaFacts>(&source)?.validate()?,
            kind => return Err(format!("unsupported cross-language fixture kind: {kind}").into()),
        }
        validated.push(format!("{}:{}", fixture.kind, fixture.path));
    }
    println!("{}", serde_json::to_string_pretty(&serde_json::json!({
        "schemaVersion": manifest.schema_version,
        "validated": validated,
    }))?);
    Ok(())
}
