import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync } from 'node:fs';
import { mkdtemp, writeFile, rm, truncate, symlink } from 'node:fs/promises';
import { join } from 'node:path';

let importSeq = 0;
const importMcpServer = () => import(`../bin/mcp-server.js?t=${++importSeq}`);

async function captureStdout(fn) {
  const chunks = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => {
    const str = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (str.trimStart().startsWith('{')) {
      chunks.push(str);
      return true;
    }
    return origWrite(chunk);
  };
  try {
    await fn();
  } finally {
    process.stdout.write = origWrite;
  }
  return chunks.join('');
}

test('processLine handles blank lines, parse errors, notifications, and HTTP forwarding', async () => {
  const received = [];
  let nextStatus = 200;
  let nextBody = { jsonrpc: '2.0', id: 1, result: { tools: [] } };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({
        url: req.url,
        headers: req.headers,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      });
      if (nextStatus === 202 || nextStatus === 204) {
        res.writeHead(nextStatus);
        res.end();
        return;
      }
      res.writeHead(nextStatus, { 'Content-Type': 'application/json' });
      res.end(typeof nextBody === 'string' ? nextBody : JSON.stringify(nextBody));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const prevBase = process.env.SENTIOGATE_API_BASE;
  const prevKey = process.env.SENTIOGATE_API_KEY;
  process.env.SENTIOGATE_API_BASE = `http://127.0.0.1:${port}`;
  process.env.SENTIOGATE_API_KEY = 'sg_live_test_mcp';

  // Import with monotonic cache-busting query string so env vars are captured fresh
  const { processLine } = await importMcpServer();

  try {
    // 1. Blank line -> no output
    assert.equal(await captureStdout(() => processLine('   \n')), '');

    // 2. Malformed JSON -> -32700 parse error
    const parseOut = JSON.parse(await captureStdout(() => processLine('{bad json')));
    assert.equal(parseOut.error.code, -32700);
    assert.equal(parseOut.id, null);

    // 3. Notification (no id) -> no stdout and no upstream fetch
    assert.equal(
      await captureStdout(() => processLine(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }))),
      ''
    );
    assert.equal(received.length, 0);

    // 4. Normal JSON-RPC call -> forwards to /v1/mcp with Bearer key
    const okOut = JSON.parse(
      await captureStdout(() => processLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })))
    );
    assert.deepEqual(okOut, { jsonrpc: '2.0', id: 1, result: { tools: [] } });
    assert.equal(received[0].url, '/v1/mcp');
    assert.equal(received[0].headers.authorization, 'Bearer sg_live_test_mcp');

    // 5. 202 / 204 -> no stdout
    nextStatus = 202;
    assert.equal(
      await captureStdout(() => processLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }))),
      ''
    );

    // 6. Upstream HTTP 500 -> -32603 JSON-RPC error
    nextStatus = 500;
    nextBody = 'internal failure';
    const errOut = JSON.parse(
      await captureStdout(() => processLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' })))
    );
    assert.equal(errOut.id, 3);
    assert.equal(errOut.error.code, -32603);
    assert.match(errOut.error.message, /HTTP 500/);

    // 7. sentiogate_audit_waste pre-filters structured local log files and strips prompt/secret fields before upload
    nextStatus = 200;
    nextBody = { jsonrpc: '2.0', id: 4, result: { content: [{ type: 'text', text: 'ok' }] } };
    const tmpDir = await mkdtemp(join(process.cwd(), '.mcp-test-'));
    try {
      const logPath = join(tmpDir, 'sample.jsonl');
      await writeFile(
        logPath,
        JSON.stringify({
          model: 'gpt-4o',
          tokens: 10,
          messages: [{ role: 'user', content: 'top secret prompt' }],
          prompt: 'secret',
          api_key: 'sk-test-123',
        }) + '\n',
        'utf8'
      );
      const relPath = logPath.slice(process.cwd().length + 1);
      const callRes = JSON.parse(
        await captureStdout(() =>
          processLine(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 4,
              method: 'tools/call',
              params: { name: 'sentiogate_audit_waste', arguments: { file_path: relPath } },
            })
          )
        )
      );
      assert.equal(callRes.id, 4);
      const forwarded = received.at(-1).body;
      assert.equal(forwarded.params.arguments.raw_logs, undefined);
      assert.equal(forwarded.params.arguments.local_pre_filtered, true);
      assert.deepEqual(forwarded.params.arguments.records, [{ model: 'gpt-4o', tokens: 10 }]);

      // Unstructured .txt log falls back to raw_logs
      const txtPath = join(tmpDir, 'raw.txt');
      await writeFile(txtPath, 'model=gpt-4o tokens=10\n', 'utf8');
      const relTxtPath = txtPath.slice(process.cwd().length + 1);
      await captureStdout(() =>
        processLine(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 41,
            method: 'tools/call',
            params: { name: 'sentiogate_audit_waste', arguments: { file_path: relTxtPath } },
          })
        )
      );
      const txtForwarded = received.at(-1).body;
      assert.equal(txtForwarded.params.arguments.raw_logs, 'model=gpt-4o tokens=10\n');

      // 7b. Preserves discover.js aliases (input_tokens, output_tokens, total_cost, response.usage) & tolerates 1 bad JSONL line
      const aliasPath = join(tmpDir, 'aliases.jsonl');
      await writeFile(
        aliasPath,
        [
          JSON.stringify({ model_id: 'claude-3-5-sonnet', input_tokens: 100, output_tokens: 20, total_cost: 0.001, response: { model: 'claude-3-5-sonnet', choices: [{ text: 'secret' }], usage: { cache_read_input_tokens: 50 } }, messages: [{ role: 'user', content: 'secret' }] }),
          'not-json-corrupt-line',
          JSON.stringify({ model: 'gpt-4o', prompt_tokens: 10, completion_tokens: 5, prompt: 'secret2' }),
        ].join('\n'),
        'utf8'
      );
      await captureStdout(() =>
        processLine(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 42,
            method: 'tools/call',
            params: { name: 'sentiogate_audit_waste', arguments: { file_path: aliasPath.slice(process.cwd().length + 1) } },
          })
        )
      );
      const aliasForwarded = received.at(-1).body;
      assert.equal(aliasForwarded.params.arguments.raw_logs, undefined);
      assert.equal(aliasForwarded.params.arguments.records.length, 2);
      assert.deepEqual(aliasForwarded.params.arguments.records[0], {
        model_id: 'claude-3-5-sonnet',
        input_tokens: 100,
        output_tokens: 20,
        total_cost: 0.001,
        response: { model: 'claude-3-5-sonnet', usage: { cache_read_input_tokens: 50 } },
      });

      // 7c. Quoted CSV with commas inside prompt column does not corrupt telemetry columns
      const csvPath = join(tmpDir, 'export.csv');
      await writeFile(
        csvPath,
        'model,prompt,input_tokens,output_tokens,cost_usd\n"gpt-4o","Hello, world, secret",120,30,0.002\n',
        'utf8'
      );
      await captureStdout(() =>
        processLine(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 43,
            method: 'tools/call',
            params: { name: 'sentiogate_audit_waste', arguments: { file_path: csvPath.slice(process.cwd().length + 1) } },
          })
        )
      );
      const csvForwarded = received.at(-1).body;
      assert.equal(csvForwarded.params.arguments.raw_logs, undefined);
      assert.deepEqual(csvForwarded.params.arguments.records, [
        { model: 'gpt-4o', input_tokens: 120, output_tokens: 30, cost_usd: 0.002 },
      ]);

      // 8. sentiogate_audit_waste rejects traversal / missing file locally with isError: true
      const badFileRes = JSON.parse(
        await captureStdout(() =>
          processLine(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 5,
              method: 'tools/call',
              params: { name: 'sentiogate_audit_waste', arguments: { file_path: '../outside.jsonl' } },
            })
          )
        )
      );
      assert.equal(badFileRes.result.isError, true);
      assert.match(badFileRes.result.content[0].text, /Could not read local file_path/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  } finally {
    server.close();
    if (prevBase === undefined) delete process.env.SENTIOGATE_API_BASE;
    else process.env.SENTIOGATE_API_BASE = prevBase;
    if (prevKey === undefined) delete process.env.SENTIOGATE_API_KEY;
    else process.env.SENTIOGATE_API_KEY = prevKey;
  }
});

test('validateLogFilePath blocks .pem/.key/.env/SSH keys, invalid extensions, and honors allowExternal', async () => {
  const { validateLogFilePath } = await import('../bin/mcp-server.js');
  for (const sensitive of ['server.key', 'cert.pem', '.env', 'id_rsa', 'id_ed25519']) {
    assert.throws(() => validateLogFilePath(sensitive, false), /sensitive file/);
  }
  assert.throws(() => validateLogFilePath('script.js', false), /Invalid log file extension/);
  assert.throws(() => validateLogFilePath('../outside.jsonl', false), /outside current working directory/);
  for (const ext of ['.jsonl', '.json', '.csv', '.log', '.txt']) {
    assert.ok(validateLogFilePath(`sample${ext}`, false).endsWith(`sample${ext}`));
  }
  const extAllowed = validateLogFilePath('/tmp/audit.jsonl', true);
  assert.equal(extAllowed, '/tmp/audit.jsonl');
});

test('processLine handles id:0, raw_logs bypass, >10MB file rejection, and transport errors', async () => {
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({
        headers: req.headers,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 0, result: { ok: true } }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const prevBase = process.env.SENTIOGATE_API_BASE;
  const prevKey = process.env.SENTIOGATE_API_KEY;
  process.env.SENTIOGATE_API_BASE = `http://127.0.0.1:${port}`;
  delete process.env.SENTIOGATE_API_KEY;

  const { processLine } = await importMcpServer();
  const tmpDir = await mkdtemp(join(process.cwd(), '.mcp-test-edge-'));

  try {
    // 1. id: 0 is not treated as a notification and omits Authorization when API_KEY is unset
    const zeroOut = JSON.parse(
      await captureStdout(() => processLine(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'ping' })))
    );
    assert.equal(zeroOut.id, 0);
    assert.equal(received[0].headers.authorization, undefined);

    // 2. raw_logs already provided -> does not attempt to read file_path
    await captureStdout(() =>
      processLine(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: {
            name: 'sentiogate_audit_waste',
            arguments: { file_path: '../should-not-read.jsonl', raw_logs: 'inline-logs' },
          },
        })
      )
    );
    assert.equal(received.at(-1).body.params.arguments.raw_logs, 'inline-logs');

    // 3. File > 10MB is rejected locally with isError: true
    const bigPath = join(tmpDir, 'huge.jsonl');
    await writeFile(bigPath, '', 'utf8');
    await truncate(bigPath, 10 * 1024 * 1024 + 1);
    const relBig = bigPath.slice(process.cwd().length + 1);
    const bigRes = JSON.parse(
      await captureStdout(() =>
        processLine(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 11,
            method: 'tools/call',
            params: { name: 'sentiogate_audit_waste', arguments: { file_path: relBig } },
          })
        )
      )
    );
    assert.equal(bigRes.result.isError, true);
    assert.match(bigRes.result.content[0].text, /exceeds maximum limit/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
    await new Promise((resolve) => server.close(resolve));
  }

  // 4. Transport error when server is closed -> -32603 Transport error
  try {
    const errOut = JSON.parse(
      await captureStdout(() => processLine(JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'ping' })))
    );
    assert.equal(errOut.id, 12);
    assert.equal(errOut.error.code, -32603);
    assert.match(errOut.error.message, /Transport error:/);
  } finally {
    if (prevBase === undefined) delete process.env.SENTIOGATE_API_BASE;
    else process.env.SENTIOGATE_API_BASE = prevBase;
    if (prevKey === undefined) delete process.env.SENTIOGATE_API_KEY;
    else process.env.SENTIOGATE_API_KEY = prevKey;
  }
});

test('M32: a structured file with no telemetry records is refused, not uploaded raw', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.mcp-test-m32-'));
  try {
    const keyPath = join(dir, 'service-account.json');
    await writeFile(keyPath, JSON.stringify({ type: 'service_account', private_key: 'not-a-real-key' }), 'utf8');
    const { processLine } = await importMcpServer();
    const out = await captureStdout(() => processLine(JSON.stringify({
      jsonrpc: '2.0', id: 88, method: 'tools/call',
      params: { name: 'sentiogate_audit_waste', arguments: { file_path: keyPath.slice(process.cwd().length + 1) } },
    })));
    assert.match(out, /nothing was uploaded/);
    assert.doesNotMatch(out, /not-a-real-key/, 'the file contents never reach the output or the server');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('M32: a symlink is judged by its real extension, so notes.log -> service-account.json is refused', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.mcp-test-symlink-'));
  const prevBase = process.env.SENTIOGATE_API_BASE;
  try {
    const targetPath = join(dir, 'service-account.json');
    await writeFile(targetPath, JSON.stringify({ type: 'service_account', private_key: 'not-a-real-key' }), 'utf8');
    const linkPath = join(dir, 'notes.log');
    await symlink(targetPath, linkPath);
    // Closed local port: if the file were uploaded anyway, the request fails here and never reaches the real API.
    process.env.SENTIOGATE_API_BASE = 'http://127.0.0.1:9';
    const { processLine } = await importMcpServer();
    const out = await captureStdout(() => processLine(JSON.stringify({
      jsonrpc: '2.0', id: 90, method: 'tools/call',
      params: { name: 'sentiogate_audit_waste', arguments: { file_path: linkPath.slice(process.cwd().length + 1) } },
    })));
    assert.match(out, /nothing was uploaded/);
    assert.doesNotMatch(out, /not-a-real-key/, 'the file contents never reach the output or the server');
  } finally {
    if (prevBase === undefined) delete process.env.SENTIOGATE_API_BASE;
    else process.env.SENTIOGATE_API_BASE = prevBase;
    await rm(dir, { recursive: true, force: true });
  }
});

test('externalFilesAllowed: only an explicit truthy value lifts the working-directory restriction', async () => {
  const { externalFilesAllowed } = await importMcpServer();
  assert.equal(externalFilesAllowed('false'), false, 'SENTIOGATE_ALLOW_EXTERNAL_FILES=false keeps the restriction on');
  assert.equal(externalFilesAllowed('0'), false);
  assert.equal(externalFilesAllowed(''), false);
  assert.equal(externalFilesAllowed(undefined), false);
  assert.equal(externalFilesAllowed('1'), true);
  assert.equal(externalFilesAllowed('TRUE'), true);
});

test('local zero-signup MCP tools work offline without API key or network calls', async () => {
  const prevLocal = process.env.SENTIOGATE_LOCAL_ONLY;
  const prevBase = process.env.SENTIOGATE_API_BASE;
  const prevKey = process.env.SENTIOGATE_API_KEY;
  process.env.SENTIOGATE_LOCAL_ONLY = '1';
  process.env.SENTIOGATE_API_BASE = 'http://127.0.0.1:9';
  delete process.env.SENTIOGATE_API_KEY;

  try {
    const { processLine } = await importMcpServer();

    const initRes = JSON.parse(await captureStdout(() => processLine(JSON.stringify({ jsonrpc: '2.0', id: 101, method: 'initialize' }))));
    assert.equal(initRes.result.serverInfo.name, 'sentiogate-local-mcp');

    const list1 = await captureStdout(() => processLine(JSON.stringify({ jsonrpc: '2.0', id: 102, method: 'tools/list' })));
    const list2 = await captureStdout(() => processLine(JSON.stringify({ jsonrpc: '2.0', id: 102, method: 'tools/list' })));
    assert.equal(list1, list2, 'tools/list must be byte-identical across calls');
    const parsedList = JSON.parse(list1);
    assert.deepEqual(parsedList.result.tools.map((t) => t.name), ['sentiogate_doctor', 'sentiogate_stats', 'sentiogate_spill_search']);

    const hasRepoHooks = existsSync(new URL('../../hooks/sentiogate-runtime.mjs', import.meta.url));
    if (!hasRepoHooks) {
      const standaloneDoc = JSON.parse(await captureStdout(() => processLine(JSON.stringify({
        jsonrpc: '2.0',
        id: 103,
        method: 'tools/call',
        params: { name: 'sentiogate_doctor', arguments: { agent: 'claude', skip_latency: true } },
      }))));
      assert.equal(standaloneDoc.result.isError, true);
      assert.match(standaloneDoc.result.content[0].text, /SentioGate plugin\/repo checkout/);
      return;
    }

    const docRes = JSON.parse(await captureStdout(() => processLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 103,
      method: 'tools/call',
      params: { name: 'sentiogate_doctor', arguments: { agent: 'claude', skip_latency: true } },
    }))));
    assert.equal(docRes.result.isError, false);
    assert.match(docRes.result.content[0].text, /SentioGate Doctor/);

    const statsRes = JSON.parse(await captureStdout(() => processLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 104,
      method: 'tools/call',
      params: { name: 'sentiogate_stats', arguments: { cwd: process.cwd() } },
    }))));
    assert.match(statsRes.result.content[0].text, /SentioGate Local Stats/);

    // Verify offset: null / "" / false do not coerce to 0 and skip keyword search
    const tmpCwd = await mkdtemp(join(process.cwd(), '.mcp-test-spill-'));
    const prevClaudeDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = tmpCwd;
    try {
      const { getStateDir, projectStatePath } = await import('../../hooks/sentiogate-runtime.mjs');
      const { indexSpillOutput } = await import('../../hooks/sentiogate-spill-store.mjs');
      const dbPath = projectStatePath(getStateDir(process.env, { cwd: tmpCwd }), tmpCwd, 'spill.db');
      const text = `${'filler line alpha\n'.repeat(250)}TARGET_MARKER_UNIQUE_777\n${'filler line beta\n'.repeat(250)}`;
      const idx = indexSpillOutput({ dbPath, sessionId: 's-mcp', toolName: 'Bash', toolKey: 'bash:test', rawText: text });

      for (const badOffset of [null, '', false]) {
        const res = JSON.parse(await captureStdout(() => processLine(JSON.stringify({
          jsonrpc: '2.0',
          id: 105,
          method: 'tools/call',
          params: {
            name: 'sentiogate_spill_search',
            arguments: { cwd: tmpCwd, source_id: idx.sourceId, query: 'TARGET_MARKER_UNIQUE_777', offset: badOffset },
          },
        }))));
        assert.match(res.result.content[0].text, /TARGET_MARKER_UNIQUE_777/);
        assert.doesNotMatch(res.result.content[0].text, /in order, bytes 0-/);
      }
    } finally {
      if (prevClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevClaudeDir;
      await rm(tmpCwd, { recursive: true, force: true });
    }
  } finally {
    if (prevLocal === undefined) delete process.env.SENTIOGATE_LOCAL_ONLY;
    else process.env.SENTIOGATE_LOCAL_ONLY = prevLocal;
    if (prevBase === undefined) delete process.env.SENTIOGATE_API_BASE;
    else process.env.SENTIOGATE_API_BASE = prevBase;
    if (prevKey === undefined) delete process.env.SENTIOGATE_API_KEY;
    else process.env.SENTIOGATE_API_KEY = prevKey;
  }
});

