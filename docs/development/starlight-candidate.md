# Private Starlight Linux candidate CLI

`tools/starlight-candidate.ts` prepares and verifies a private, unsigned Linux
x86_64 Starlight candidate. It is a local review tool, not a release or update
deployment path.

## Trust inputs

The CLI never creates approval values and never treats values it generated as
approved. A reviewer or separate approval process must supply every hash out of
band. Hashes are for the exact file bytes, not for canonicalized JSON.

`prepare` requires the SHA-256 of the exact approved `pin.json` bytes:

```sh
deno run --allow-read --allow-write --allow-run --allow-env \
  tools/starlight-candidate.ts prepare \
  /path/input /path/new-output \
  <approved-floorp-commit-sha> <approved-pin-json-sha256>
```

The input directory must contain only `archive.json`, `archive.zip`,
`mar-tools/`, `observation.json`, `observation.zip`, `pin.json`, and `run.json`.
The pin hash is checked before the pin is parsed or any pinned MAR tool is run.
The three MAR tools are then copied once while hashing; the copy that matched
the approved byte pin is the copy executed.

Candidate verification requires an approval JSON file independent of the
candidate directory:

```json
{
  "schema": "starlight-linux-candidate-approval-v1",
  "receipt": {
    "sha256": "<sha256 of exact starlight-candidate.json bytes>",
    "size": 0
  },
  "artifacts": {
    "package": {
      "sha256": "<sha256 of exact package tar.xz bytes>",
      "size": 0
    },
    "unsignedMar": {
      "sha256": "<sha256 of exact unsigned MAR bytes>",
      "sha512": "<sha512 of exact unsigned MAR bytes>",
      "size": 0
    },
    "draftUpdateXml": {
      "sha256": "<sha256 of exact starlight-update.draft.xml bytes>",
      "size": 0
    }
  }
}
```

Every field is required, unknown fields are rejected, sizes are positive byte
counts, and every digest must be lowercase hex. Replace the zero sizes and
placeholder strings only through the external approval process. The CLI
intentionally has no mode that writes this approval file.

Static verification does not run the candidate `updater` or Floorp binary:

```sh
deno run --allow-read --allow-write --allow-run --allow-env \
  tools/starlight-candidate.ts verify-static \
  /path/candidate /path/approved-pin.json \
  <approved-floorp-commit-sha> /path/approval.json
```

Execution verification uses the same externally approved bytes and then runs the
candidate updater probe and Floorp proof:

```sh
deno run --allow-read --allow-write --allow-run --allow-env \
  tools/starlight-candidate.ts verify \
  /path/candidate /path/approved-pin.json \
  <approved-floorp-commit-sha> /path/approval.json
```

Both verification modes fail closed if the approval file is missing, malformed,
incomplete, or any byte pin differs. Verification reads the receipt and update
XML once, copies the package once while hashing it, and reads the MAR once while
hashing it. Extraction and execution use those same bytes: the extracted package
is the hashed copy, and a mismatch stops before the updater probe or Floorp
proof. `verify-static` still parses, copies, and safely extracts local files
with the system archiver; "static" means no candidate machine code is executed.

## Limits

- Linux x86_64 only. The checkout must be clean and exactly at the approved
  Floorp commit SHA.
- The approval pins prove only that local bytes are the bytes a caller approved.
  They do not establish a public approval process, root of trust, signing key,
  or release authorization.
- The MAR is unsigned. Successful creation or inspection is not signature
  verification and must not be represented as a signing success.
- Receipts keep `publicationAuthorized`, `updateWriterEligible`,
  `signedMarVerified`, and `updateApplicationVerified` false. The draft update
  XML is private review material, not deployed update metadata.
- `verify` executes candidate code after all pins match. Run it only in an
  appropriate local review environment. `prepare` also executes the assembled
  updater, Floorp proof, and pinned MAR tools while producing the candidate.
- This path is separate from Stable and Daylight. It must not publish artifacts,
  write public update metadata, or reuse Stable/Daylight approval as Starlight
  approval.

## Relation to the existing Daylight pin model

The Daylight signing checker binds inputs to `.github/daylight/candidate.json`
because that file is part of the reviewed checkout rather than the artifact
input. The same reviewed-pin principle applies here, but the Starlight pin and
per-candidate artifact identities are local review inputs rather than a
checked-in Daylight candidate file. The CLI therefore receives their exact
hashes or files from the caller and does not derive trust from the input or
candidate bundle itself.
