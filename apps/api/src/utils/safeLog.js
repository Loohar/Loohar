// Nothing written to the server log may carry a credential or the arguments of a database call.
//
// Prisma builds its error messages by printing the call that failed, argument values included. For
// account creation that is the password hash. So for those messages only lines that Prisma words
// itself are kept (which call failed, and why); everything else is dropped, not pattern-matched.

const PRISMA_CALL = /Invalid `[\w$.]+\(\)` invocation/;

// Matched only at the start of a line (the echoed arguments are always indented). Each names a
// model, field, constraint or host, never a submitted value.
const PRISMA_REASONS = [
  /^Argument `[\w.]+` is missing\./,
  /^Argument `[\w.]+`: Invalid value provided\. Expected [\w ()|[\]]+?(?=, provided|\.|$)/,
  /^Invalid value for argument `[\w.]+`/,
  /^Unknown (argument|field) `[\w.]+`/,
  /^Unique constraint failed on the (fields|constraint): \(?[`\w, ]+\)?/,
  /^Foreign key constraint (failed|violated) on the (field|constraint): `[\w ()]+`/,
  /^Null constraint violation on the (fields|constraint): \(?[`\w, ]+\)?/,
  /^The (column|table) `[\w.]+` does not exist in the current database\./,
  /^Can't reach database server at `[\w.:-]+`/,
  /^Timed out fetching a new connection from the connection pool/,
  /^Server has closed the connection\./,
  /^Transaction API error: Transaction (already closed|not found)/,
  /^An operation failed because it depends on one or more records that were required but not found\./
];

// For every other message: remove anything shaped like a credential.
const SECRET_SHAPES = [
  [/\$2[abxy]?\$\d{2}\$[./A-Za-z0-9]{1,53}/g, "[redacted-hash]"],
  [/\beyJ[\w-]{8,2048}\.[\w-]{8,4096}\.[\w-]{8,1024}/g, "[redacted-token]"],
  [/\bBearer\s+[\w.~+/=-]{8,}/gi, "Bearer [redacted]"],
  [/\b(?:sk|rk)_(?:live|test)_[\w*]{6,}/g, "[redacted-key]"],
  [/\bwhsec_\w{6,}/g, "[redacted-key]"],
  [/\b(?:pi|seti)_[A-Za-z0-9]+_secret_[A-Za-z0-9]+/g, "[redacted-client-secret]"],
  [/\b(postgres(?:ql)?:\/\/)\S{0,512}@/gi, "$1[redacted]@"],
  [/\b[a-f0-9]{64}\b/gi, "[redacted-digest]"],
  [/([?&](?:token|trackingToken|code|key|secret|signature)=)[^&\s'"]+/gi, "$1[redacted]"]
];

const MAX_MESSAGE = 8000;

export function redactSecrets(text) {
  const bounded = String(text ?? "").slice(0, MAX_MESSAGE);
  return SECRET_SHAPES.reduce((value, [pattern, replacement]) => value.replace(pattern, replacement), bounded);
}

export function safeErrorMessage(error) {
  const message = String((typeof error === "string" ? error : error?.message) ?? "");
  const call = message.match(PRISMA_CALL)?.[0];
  if (!call && !String(error?.name || "").startsWith("PrismaClientValidation")) return redactSecrets(message);
  // Prisma's explanation follows the echoed arguments. Reading only past their closing brace means
  // nothing submitted, including an object key containing a line break, can pose as an explanation.
  const end = message.lastIndexOf("\n}\n");
  const explanation = end < 0 ? message : message.slice(end + 3);
  const reasons = explanation
    .split("\n")
    .map((line) => PRISMA_REASONS.map((pattern) => line.slice(0, 300).match(pattern)?.[0]).find(Boolean))
    .filter(Boolean);
  // The database's own five-character error code identifies the fault without any row data.
  const sqlState = explanation.match(/(?:Code: `|code: ")([0-9A-Z]{5})[`"]/)?.[1];
  if (sqlState) reasons.push(`database code ${sqlState}`);
  return [call || "Prisma validation error", ...(reasons.length ? [...new Set(reasons)] : ["details withheld"])].join(" | ");
}

// Stack frames only. The text above them repeats the message.
const STACK_FRAME = /^\s+at (?:.*\((?:file:|node:|\/)[^()]*:\d+:\d+\)|(?:async )?(?:file:|node:|\/)\S*:\d+:\d+)$/;

export function safeStack(stack) {
  return String(stack ?? "").split("\n").filter((line) => STACK_FRAME.test(line)).slice(0, 30).join("\n");
}

export function safeErrorDetails(error) {
  return {
    name: error?.name,
    code: error?.code,
    message: safeErrorMessage(error),
    stack: safeStack(error?.stack)
  };
}
