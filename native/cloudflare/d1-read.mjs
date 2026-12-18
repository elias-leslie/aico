// A backup is one plain SELECT. D1 Read is the provider permission boundary.
// Keep SQL off argv. Lex quoted text before rejecting separators or comments.
function selectStatement(input) {
  const sql = input.trim().replace(/;$/, '').trimEnd()
  const reject = () => { throw new Error('Provide one plain SELECT on standard input.') }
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

export async function queryD1(endpoint, grant, database, input) {
  if (!databaseId(database) || database !== grant?.database_id ||
      typeof grant.account_id !== 'string' || !/^[a-f0-9]{32}$/i.test(grant.account_id) ||
      typeof grant.api_token !== 'string' || !grant.api_token || /\s/.test(grant.api_token))
    throw new Error('This database does not match the approved D1 reader.')
  const sql = selectStatement(input)
  try {
    const response = await fetch(`${endpoint}/accounts/${grant.account_id}/d1/database/${database}/query`, {
      method: 'POST', redirect: 'error',
      headers: { authorization: `Bearer ${grant.api_token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ sql }),
    })
    if (!response.ok) throw new Error()
    const data = await response.json()
    const result = data?.result?.[0]
    if (data?.success !== true || (data.errors !== undefined && (!Array.isArray(data.errors) || data.errors.length)) || !Array.isArray(data.result) ||
        data.result.length !== 1 || result?.success !== true || result.error ||
        result.meta?.changed_db !== false || result.meta?.rows_written !== 0 || (result.meta?.changes ?? 0) !== 0 ||
        !Array.isArray(result.results) ||
        !result.results.every((row) => row && typeof row === 'object' && !Array.isArray(row)))
      throw new Error()
    const output = JSON.stringify({ results: result.results })
    if (output.includes(grant.api_token)) throw new Error()
    return output
  } catch {
    // Never relay SQL, rows, request details or provider diagnostics.
    throw new Error('D1 read failed or returned an incomplete result.')
  }
}
