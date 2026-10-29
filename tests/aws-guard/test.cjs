const g = require("./classify.cjs");
let fail = 0, n = 0;
function t(name, got, want) {
  n++;
  const ok = got === want;
  if (!ok) fail++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}  → ${got}${ok ? "" : ` (want ${want})`}`);
}
const cli = (c) => g.classifyAwsCli(c).verdict;
const run = (code) => g.classifyRunScript(code).verdict;
const call = (svc, op, extra = "") => `r = await call_boto3(service_name="${svc}", operation_name="${op}"${extra})\nresult = r`;

// ── CLI: reads pass ───────────────────────────────────────────────────────────
for (const c of [
  "aws ec2 describe-instances --profile cn-x-admin --region eu-central-1",
  "aws --profile eu-main-admin s3 ls",
  "aws s3api list-buckets",
  "aws sts get-caller-identity",
  "AWS_PROFILE=eu-main-admin aws iam list-roles --output json | jq .",
  "aws lambda list-functions --query 'Functions[].FunctionName'",
  "aws logs tail /aws/lambda/x --since 1h",
  "aws ec2 wait instance-running --instance-ids i-1",
  "aws configure list-profiles",
  "aws configure get region",
  "aws sso login --sso-session cn-sso",
  "aws ssm get-parameter --name /a/b",
  "aws dynamodb scan --table-name t",
  "aws",
  "aws help",
  "aws ec2 help",
  "ls ~/.aws && cat ~/.aws/config",
  "git commit -m 'x' && aws s3 ls",
]) t(`cli allow: ${c}`, cli(c), "allow");

// ── CLI: changes ask ──────────────────────────────────────────────────────────
for (const c of [
  "aws s3 rm s3://b/k --recursive",
  "aws s3 cp x s3://b/x",
  "aws s3 sync . s3://b",
  "aws s3 mb s3://new",
  "aws s3api delete-object --bucket b --key k",
  "aws ec2 terminate-instances --instance-ids i-1",
  "aws iam delete-user --user-name u",
  "aws iam attach-role-policy --role-name r --policy-arn a",
  "aws lambda invoke --function-name f out.json",
  "aws cloudformation deploy --stack-name s --template-file t",
  "aws athena start-query-execution --query-string x",
  "aws ssm send-command --document-name d",
  "aws ssm start-session --target i-1",
  "aws configure set region x",
  "aws configure sso",
  "aws totallymadeup frobnicate",
  "aws $SVC $OP",
  "aws ec2 $(echo terminate-instances)",
  "aws s3 ls && aws s3 rm s3://b/k",
  "git status; aws ec2 stop-instances --instance-ids i-1",
  "echo hi | aws s3 cp - s3://b/k",
  "/opt/homebrew/bin/aws ec2 delete-vpc --vpc-id v",
  "aws --profile p --region r ec2 delete-vpc --vpc-id v",
  "aws ec2 delete-vpc --vpc-id v --profile p",
]) t(`cli ask: ${c}`, cli(c), "ask");

// ── CLI: secrets block ────────────────────────────────────────────────────────
for (const c of [
  "aws secretsmanager get-secret-value --secret-id s",
  "aws secretsmanager batch-get-secret-value --secret-id-list a",
  "aws ssm get-parameter --name /a --with-decryption",
  "aws ssm get-parameters-by-path --path /a --with-decryption --recursive",
  "aws kms decrypt --ciphertext-blob fileb://x",
  "aws sts assume-role --role-arn a --role-session-name s",
  "aws sts get-session-token",
  "aws sso get-role-credentials --role-name r --account-id 1 --access-token t",
  "aws configure export-credentials --profile p",
  "aws configure get aws_secret_access_key",
  "aws configure get aws_session_token",
  "aws ecr get-login-password",
  "aws ecr get-authorization-token",
  "aws eks get-token --cluster-name c",
  "aws ec2 get-password-data --instance-id i-1",
  "aws iam create-access-key --user-name u",
  "aws apigateway get-api-key --api-key k --include-value",
  "aws s3 ls && aws secretsmanager get-secret-value --secret-id s",
  "aws rds generate-db-auth-token --hostname h --port 5432 --username u",
]) t(`cli block: ${c}`, cli(c), "block");
t("cli allow: ssm --no-with-decryption", cli("aws ssm get-parameter --name x --no-with-decryption"), "allow");

// ── run_script ────────────────────────────────────────────────────────────────
t("script allow: ListBuckets", run(call("s3", "ListBuckets")), "allow");
t("script allow: get_caller_identity", run(call("sts", "GetCallerIdentity")), "allow");
t("script allow: DescribeInstances multi", run(call("ec2", "DescribeInstances", ', region_name="eu-central-1"') + "\n" + call("ec2", "DescribeVolumes")), "allow");
t("script allow: snake_case fallback read", run(call("s3", "list_buckets")), "allow");
t("script allow: no AWS calls at all", run("import json\nresult = {'a': 1}\nresult"), "allow");
t("script allow: re.compile is not exec", run("import re\np = re.compile('x')\n" + call("sts", "GetCallerIdentity")), "allow");
t("script allow: aws_mcp.search_functions", run('help(aws_mcp)\nawait aws_mcp.search_functions("x")'), "allow");
t("script allow: multiline kwargs", run('x = await call_boto3(\n  service_name="iam",\n  operation_name="ListRoles",\n  params={"MaxItems": 5},\n)'), "allow");
t("script allow: SSM WithDecryption False", run(call("ssm", "GetParameter", ', params={"Name":"/a","WithDecryption":False}')), "allow");
t("script ask: DeleteObject", run(call("s3", "DeleteObject", ', params={"Bucket":"b","Key":"k"}')), "ask");
t("script ask: TerminateInstances after a read", run(call("ec2", "DescribeInstances") + "\n" + call("ec2", "TerminateInstances")), "ask");
t("script ask: unknown op", run(call("s3", "FrobnicateBucket")), "ask");
t("script ask: unknown service", run(call("nosuchsvc", "ListThings")), "ask");
t("script ask: dynamic operation", run('op = "Delete"+"Bucket"\nawait call_boto3(service_name="s3", operation_name=op)'), "ask");
t("script ask: dynamic service", run('await call_boto3(service_name=s, operation_name="ListBuckets")'), "ask");
t("script ask: kwargs splat", run("await call_boto3(**spec)"), "ask");
t("script ask: alias", run('f = call_boto3\nawait f(service_name="s3", operation_name="DeleteBucket")'), "ask");
t("script ask: getattr", run('await getattr(__builtins__, "ex"+"ec")("x")'), "ask");
t("script ask: importlib", run("import importlib"), "ask");
t("script ask: other aws_mcp helper", run("await aws_mcp.deploy_stack(x)"), "ask");
t("script block: GetSecretValue", run(call("secretsmanager", "GetSecretValue", ', params={"SecretId":"s"}')), "block");
t("script block: secret mixed with delete", run(call("s3", "DeleteObject") + "\n" + call("secretsmanager", "get_secret_value")), "block");
t("script block: SSM WithDecryption True", run(call("ssm", "GetParameter", ', params={"Name":"/a","WithDecryption":True}')), "block");
t("script block: AssumeRole", run(call("sts", "AssumeRole")), "block");
t("script block: Decrypt", run(call("kms", "Decrypt")), "block");
t("script block: s3api alias service", run(call("s3api", "DeleteObject").replace("DeleteObject", "DeleteObject")), "ask");

// ── MCP wrapper ───────────────────────────────────────────────────────────────
const mcp = (tool, input) => g.classifyAwsMcp(tool, input);
t("mcp non-aws tool ignored", String(mcp("mcp__ms365__send_mail", {})), "null");
t("mcp docs search allowed", mcp("mcp__aws__aws___search_documentation", {}).verdict, "allow");
t("mcp list_regions allowed", mcp("mcp__aws__aws___list_regions", {}).verdict, "allow");
t("mcp get_tasks allowed", mcp("mcp__aws__aws___get_tasks", {}).verdict, "allow");
t("mcp unknown aws tool asks", mcp("mcp__aws__aws___new_thing", {}).verdict, "ask");
t("mcp run_script routes + profile", JSON.stringify(mcp("mcp__aws__aws___run_script", { code: call("ec2", "TerminateInstances"), aws_profile: "p" })), JSON.stringify({ verdict: "ask", items: ["ec2 TerminateInstances"], profile: "p" }));
t("mcp presign download allowed", mcp("mcp__aws__aws___get_presigned_url", { requests: [{ operation: "download", bucket: "b", key: "k" }] }).verdict, "allow");
t("mcp presign upload asks", mcp("mcp__aws__aws___get_presigned_url", { requests: [{ operation: "upload", bucket: "b", key: "k" }] }).verdict, "ask");
t("mcp presign mixed asks", mcp("mcp__aws__aws___get_presigned_url", { requests: [{ operation: "download", bucket: "b", key: "k" }, { operation: "upload", bucket: "b", key: "k" }] }).verdict, "ask");
t("mcp presign malformed asks", mcp("mcp__aws__aws___get_presigned_url", {}).verdict, "ask");

console.log(`\n${n - fail}/${n} passed`);
process.exit(fail ? 1 : 0);
