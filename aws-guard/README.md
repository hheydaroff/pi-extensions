# aws-guard

Used by `security.ts`. Decides whether an AWS call by the agent may run.

| verdict | meaning | what happens |
|---|---|---|
| allow | operation is a read per AWS's own IAM access levels (`read-ops.json`) | runs |
| ask | change, unclassified operation, or input the guard cannot parse | human prompt, one call only (no session grant, no AI approval) |
| block | returns a secret/credential/token (`SECRET_OPS` in `classify.ts`) | hard block; agent is told to hand the user the full command to run themselves |

Covers `aws ...` in bash and `spool_run`, and the AWS MCP server's `run_script` (every `call_boto3`), `get_presigned_url` (upload = ask) and unknown tools (ask).

- **Data**: `read-ops.json` is generated from AWS's Service Reference (`node aws-guard/build-data.mjs`, needs network). Only reads are stored, so a gap in AWS's data fails to *ask*. Re-run now and then, new services appear.
- **Secrets**: AWS files many secret-bearing calls under "Read" (GetSecretValue, GetPasswordData, ecr GetAuthorizationToken), hence the curated `SECRET_OPS`.
- **Tests**: `bash tests/aws-guard/run.sh` (classifier), AWS cases in `tests/security-boundary/harness.cjs` (prompt/block behaviour).
- **Related rules in security.json** (not in this repo): zero-access `~/.aws/sso|cli/cache`, ask-on-write `~/.aws/config`, ask for IaC apply/deploy/destroy, ask for inline boto3.
- **Known gaps**: SDK scripts run from a file (the inline-SDK bash rule only sees inline use), `docker run amazon/aws-cli`, and Lambda/ECS env vars returned by plain reads. A server-side IAM deny keyed on `aws:ViaAWSMCPService` is the backstop for MCP calls.
