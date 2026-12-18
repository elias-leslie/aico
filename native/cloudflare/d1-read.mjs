// The job can report a fixed category without forwarding any SQL, rows,
// exception text, HTTP response or credential. Only local code picks a key.
const failures = {
  grant: 'Check the saved D1 login and its read permissions.',
  binding: 'This database does not match the approved D1 reader.',
  query: 'Provide one plain SELECT on standard input.',
  refresh: 'Could not refresh and verify the D1 login.',
  auth: 'Cloudflare did not accept the D1 login.',
  permission: 'Cloudflare refused D1 access.',
  limit: 'Cloudflare rate limited the read.',
  size: 'The provider reported a size limit or a truncated response.',
  transport: 'Could not complete the Cloudflare request.',
  protocol: 'The MCP reply was missing or malformed.',
  tool: 'The Cloudflare MCP tool rejected the request.',
  json: 'The database response was incomplete or invalid JSON.',
  provider: 'The Cloudflare API reported a failure.',
  envelope: 'The Cloudflare API did not return a successful result list.',
  count: 'Expected exactly one query result.',
  statement: 'D1 did not confirm that the query succeeded.',
  metadata: 'D1 omitted the required read-only metadata.',
  change: 'D1 did not confirm a read-only result.',
  rows: 'D1 returned missing or invalid rows.',
  output: 'The response failed a credential safety check.',
}

class ReadFailure extends Error {}

export function d1Failure(stage) {
  const key = Object.hasOwn(failures, stage) ? stage : 'transport'
  return new ReadFailure(`D1 read failed [d1-${key}]. ${failures[key]}`)
}

export function d1FailureMessage(error) {
  return error instanceof ReadFailure ? error.message : undefined
}

export function providerFailureStage(text, fallback) {
  if (/truncat|too large|exceeds? (?:the )?(?:maximum|size)|\b413\b/i.test(text)) return 'size'
  if (/insufficient_scope|missing (?:permission|scope)|forbidden|\b403\b/i.test(text)) return 'permission'
  if (/authentication|unauthorized|\b401\b/i.test(text)) return 'auth'
  if (/rate limit|\b429\b/i.test(text)) return 'limit'
  return fallback
}

// A backup is one plain SELECT. D1 Read is the provider permission boundary.
// Keep SQL off argv. Lex quoted text before rejecting separators or comments.
function selectStatement(input) {
  const sql = input.trim().replace(/;$/, '').trimEnd()
  const reject = () => { throw d1Failure('query') }
  if (!/^select\s/i.test(sql) || sql.includes('\0')) reject()
  const tokens = /'(?:[^']|'')*'|"(?:[^"]|"")*"|--|\/\*|[\w]+|[^\w]/gy
  let match
  while ((match = tokens.exec(sql))) {
    const word = match[0]
    if (word === '--' || word === '/*' || /^[;'`"\[\]?$:@]$/.test(word)) reject()
    if (/^(?:attach|detach|create|alter|drop|insert|delete|update|pragma|vacuum|reindex|analyze|begin|commit|rollback|savepoint|release|load_extension|writefile|readfile|fts3_tokenizer)$/i.test(word)) reject()
    if (/^['"]/.test(word) && /^\s*\(/.test(sql.slice(tokens.lastIndex))) reject()
  }
  return sql
}

export function databaseId(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)
}

async function restQuery(endpoint, token, { method, path, body }) {
  if (typeof token !== 'string' || !token || /\s/.test(token)) throw d1Failure('grant')
  const response = await fetch(endpoint + path, {
    method, redirect: 'error',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw d1Failure(providerFailureStage(String(response.status), 'provider'))
  try { return await response.json() }
  catch { throw d1Failure('json') }
}

export async function queryD1(endpoint, grant, database, input, execute) {
  if (!databaseId(database) || database !== grant?.database_id ||
      typeof grant.account_id !== 'string' || !/^[a-f0-9]{32}$/i.test(grant.account_id))
    throw d1Failure('binding')
  const sql = selectStatement(input)
  try {
    const path = `/accounts/${grant.account_id}/d1/database/${database}/query`
    const request = { method: 'POST', path, body: { sql } }
    const data = execute ? await execute(request) : await restQuery(endpoint, grant.api_token, request)
    const result = data?.result?.[0]
    if (data?.success === false || (Array.isArray(data?.errors) && data.errors.length))
      throw d1Failure(providerFailureStage(data.errors?.[0]?.message, 'provider'))
    if (data?.success !== true || (data.errors !== undefined && !Array.isArray(data.errors)) ||
        !Array.isArray(data.result)) throw d1Failure('envelope')
    if (data.result.length !== 1) throw d1Failure('count')
    if (result?.success !== true || result.error) throw d1Failure('statement')
    if (result.meta?.changed_db == null || result.meta?.rows_written == null) throw d1Failure('metadata')
    if (result.meta.changed_db !== false || result.meta.rows_written !== 0 || (result.meta.changes ?? 0) !== 0)
      throw d1Failure('change')
    if (!Array.isArray(result.results) ||
        !result.results.every((row) => row && typeof row === 'object' && !Array.isArray(row)))
      throw d1Failure('rows')
    const output = JSON.stringify({ results: result.results })
    if (grant.api_token && (output.includes(grant.api_token) ||
        output.includes(JSON.stringify(grant.api_token).slice(1, -1)))) throw d1Failure('output')
    return output
  } catch (error) {
    // Never relay SQL, rows, request details or provider diagnostics.
    throw error instanceof ReadFailure ? error : d1Failure('transport')
  }
}
