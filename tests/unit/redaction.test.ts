/**
 * AO-007 Wave 1: 伏せ字化・冪等キーのハッシュ・ホワイトリスト整形の単体テスト
 *
 * Phase 0 HIGH-6 / Phase 1 H1–H3 の教訓（完全一致キー判定の退行、引用符付き・複数行・複数 Cookie の残留）を
 * 回帰テストとして固定する。各ケースは「秘密値が消えていること」と「周辺の文脈が残っていること」を両方検証する。
 *
 * 実行: node --test tests/unit/redaction.test.ts
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { UNRECOGNIZED_OBSERVED, hashObservedValue, sanitizeObservedRoute, sanitizeObservedValue } from '../../src/core/redaction/observed.ts';
import {
  hashIdempotencyKey,
  isSensitiveKey,
  redactText,
  redactValue,
  sanitizeWhitelistedRecord,
  summarizeError,
} from '../../src/core/redaction/redact.ts';

/** 秘密値が出力に残っていないことを検証する。 */
function assertNoLeak(output: string, ...secrets: string[]): void {
  for (const secret of secrets) {
    assert.ok(!output.includes(secret), `leaked ${JSON.stringify(secret)} in ${JSON.stringify(output)}`);
  }
}

describe('isSensitiveKey', () => {
  it('正規化した部分一致で複合キーを検出する（H2 の退行防止）', () => {
    for (const key of [
      'client_secret',
      'clientSecret',
      'CLIENT-SECRET',
      'Proxy-Authorization',
      'Authorization',
      'X-ApiKey',
      'x-api-key',
      'api_key',
      'OPENAI_API_KEY',
      'access_token',
      'accessToken',
      'refresh-token',
      'id_token',
      'password',
      'PASSWD',
      'db.password',
      'Cookie',
      'Set-Cookie',
      'session_key',
      'sessionId',
      'private_key',
      'credentials',
      'bearer_token',
      'auth-token',
      'token',
    ]) {
      assert.equal(isSensitiveKey(key), true, key);
    }
  });

  it('秘密でないキーは検出しない（maxTokens 等の誤検出を避ける）', () => {
    for (const key of ['name', 'status', 'maxTokens', 'tokenCount', 'taskId', 'path', 'remainingPercent', '', '---']) {
      assert.equal(isSensitiveKey(key), false, key);
    }
  });
});

describe('redactText: 認証スキーム', () => {
  it('引用符なしの Bearer / Basic / Token を伏せる', () => {
    const out = redactText('header Bearer abc123SECRET and then Basic Zm9vOmJhcg== plus Token tok_9f8e7d6c5b');
    assertNoLeak(out, 'abc123SECRET', 'Zm9vOmJhcg==', 'tok_9f8e7d6c5b');
    assert.match(out, /header .* and then .* plus /);
    // ヘッダー行は行全体が値として扱われる
    assert.equal(redactText('Authorization: Bearer abc123SECRET and then more'), 'Authorization: [REDACTED]');
  });

  it('二重引用符・単一引用符の Bearer / Basic / Token を伏せる', () => {
    const cases = [
      'curl -H "x: Bearer \\"quotedSecret1\\""',
      `value is Bearer "doubleQuotedSecret"`,
      `value is Bearer 'singleQuotedSecret'`,
      `value is Basic "dXNlcjpwYXNz"`,
      `value is Basic 'dXNlcjpwYXNz'`,
      `value is Token "tokenSecretValue"`,
      `value is Token 'tokenSecretValue'`,
    ];
    for (const input of cases) {
      const out = redactText(input);
      assertNoLeak(out, 'quotedSecret1', 'doubleQuotedSecret', 'singleQuotedSecret', 'dXNlcjpwYXNz', 'tokenSecretValue');
      assert.match(out, /\[REDACTED\]/);
    }
  });

  it('引用符付きの値は引用符を保つ（構造を壊さない）', () => {
    assert.equal(redactText(`Bearer "abcdef"`), 'Bearer "[REDACTED]"');
    assert.equal(redactText(`Token 'abcdef'`), "Token '[REDACTED]'");
  });

  it('複数行にまたがる引用符付きトークンと、改行で折り返された継続トークンを伏せる', () => {
    const quoted = redactText('start Bearer "line1SECRET\nline2SECRET" end');
    assertNoLeak(quoted, 'line1SECRET', 'line2SECRET');
    assert.match(quoted, /start .* end/s);

    const folded = redactText('Authorization: Bearer partOneSECRET\n    partTwoSECRET\n    partThreeSECRET\nnext: line');
    assertNoLeak(folded, 'partOneSECRET', 'partTwoSECRET', 'partThreeSECRET');
    assert.match(folded, /next: line/);

    const bare = redactText('token was Bearer firstHalfSECRET\n   secondHalfSECRET\nfollowing text');
    assertNoLeak(bare, 'firstHalfSECRET', 'secondHalfSECRET');
    assert.match(bare, /following text/);
  });

  it('Authorization / Proxy-Authorization ヘッダーは大文字小文字・スキームの有無によらず値全体を伏せる', () => {
    const out = redactText(
      ['Authorization: Basic dXNlcjpwYXNz', 'Proxy-Authorization: Bearer proxySECRET', 'authorization: bearer lowerSECRET', 'X-Request-Id: keepme'].join('\n'),
    );
    assertNoLeak(out, 'dXNlcjpwYXNz', 'proxySECRET', 'lowerSECRET');
    assert.match(out, /Proxy-Authorization: \[REDACTED\]/);
    assert.match(out, /X-Request-Id: keepme/);
  });
});

describe('redactText: Cookie', () => {
  it('Cookie / Set-Cookie ヘッダー行全体（複数 Cookie）を伏せる', () => {
    const out = redactText(
      ['GET / HTTP/1.1', 'Cookie: sid=SESSIONSECRET; theme=dark; csrf=CSRFSECRET', 'Set-Cookie: auth=SETSECRET; Path=/; HttpOnly', 'Accept: */*'].join('\n'),
    );
    assertNoLeak(out, 'SESSIONSECRET', 'CSRFSECRET', 'SETSECRET', 'theme=dark', 'HttpOnly');
    assert.match(out, /GET \/ HTTP\/1\.1/);
    assert.match(out, /Accept: \*\/\*/);
  });

  it('行頭以外（コマンドライン引数・ログ行の途中）の Cookie も伏せる', () => {
    const out = redactText(`curl -H 'Cookie: a=ONESECRET; b=TWOSECRET; c=THREESECRET' https://example.com`);
    assertNoLeak(out, 'ONESECRET', 'TWOSECRET', 'THREESECRET');
    assert.match(out, /https:\/\/example\.com/);
  });

  it('折り返された Cookie 継続行も伏せる', () => {
    const out = redactText('Cookie: a=FIRSTSECRET;\n   b=SECONDSECRET\nHost: example.com');
    assertNoLeak(out, 'FIRSTSECRET', 'SECONDSECRET');
    assert.match(out, /Host: example\.com/);
  });
});

describe('redactText: 複合キーの key=value', () => {
  it('client_secret / X-ApiKey / password / 単一引用符 password を伏せる', () => {
    const cases: [string, string][] = [
      ['client_secret=csSECRET123', 'csSECRET123'],
      ['client_secret: csSECRET123', 'csSECRET123'],
      ['X-ApiKey: apikeySECRET9', 'apikeySECRET9'],
      ["password='single quoted pw'", 'single quoted pw'],
      ['password="double quoted pw"', 'double quoted pw'],
      ['password=plainPW123', 'plainPW123'],
      ['{"password": "jsonPW123", "user": "bob"}', 'jsonPW123'],
      ['{"api_key":"jsonKEY123"}', 'jsonKEY123'],
      ['OPENAI_API_KEY=envKEY123456', 'envKEY123456'],
      ['access_token=accSECRET&state=ok', 'accSECRET'],
      ['--password cliPW123 --verbose', 'cliPW123'],
      ['--api-key cliKEY123', 'cliKEY123'],
      ['refresh_token = refreshSECRET', 'refreshSECRET'],
      ['sessionId=sess123SECRET', 'sess123SECRET'],
    ];
    for (const [input, secret] of cases) {
      const out = redactText(input);
      assertNoLeak(out, secret);
      assert.match(out, /\[REDACTED\]/, input);
    }
  });

  it('直前に無関係なラベルがあっても内側の秘密キーを見落とさない', () => {
    const out = redactText('call failed: client_secret=sumSECRET; retry later: password=laterPW');
    assertNoLeak(out, 'sumSECRET', 'laterPW');
    assert.match(out, /call failed: client_secret=\[REDACTED\]; retry later: password=\[REDACTED\]/);
  });

  it('JSON 文字列化（エスケープ付き引用符）された値も伏せる', () => {
    const nested = JSON.stringify({ msg: '{"password":"nestedPW","user":"bob"}', hdr: 'x: Bearer "escapedTOKEN"' });
    const out = redactText(nested);
    assertNoLeak(out, 'nestedPW', 'escapedTOKEN');
    assert.match(out, /bob/);
    assert.equal(redactText(out), out);
  });

  it('周辺の文脈と、秘密でないキーは保持する', () => {
    const out = redactText('user=bob maxTokens=4096 status=ok password=hunter2 mode=fast');
    assert.match(out, /user=bob/);
    assert.match(out, /maxTokens=4096/);
    assert.match(out, /status=ok/);
    assert.match(out, /mode=fast/);
    assertNoLeak(out, 'hunter2');
  });

  it('URL の認証情報（user:pass@host）を伏せる', () => {
    const out = redactText('clone https://deploy:urlPASS123@git.example.com/org/repo.git');
    assertNoLeak(out, 'urlPASS123', 'deploy:');
    assert.match(out, /git\.example\.com\/org\/repo\.git/);
  });
});

describe('redactText: トークン形式・鍵・識別子', () => {
  it('JWT を伏せる', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    const out = redactText(`token ${jwt} done`);
    assertNoLeak(out, jwt, 'eyJzdWIi');
    assert.match(out, /done/);
    assertNoLeak(redactText(`jwt=${jwt}`), jwt);
  });

  it('プロバイダー API キーを伏せる', () => {
    const keys = [
      'sk-ant-api03-AbCdEfGhIjKlMnOp',
      'sk-proj1234567890abcdef',
      'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
      'gho_abcdefghijklmnopqrstuv',
      'ghs_abcdefghijklmnopqrstuv',
      'github_pat_11ABCDEFG0abcdefghijkl_mnop',
      'xoxb-1234567890-abcdefghij',
      'xoxp-1234567890-abcdefghij',
      'AIzaSyA1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P',
      'AKIAIOSFODNN7EXAMPLE',
    ];
    for (const key of keys) {
      const out = redactText(`using ${key} for the call`);
      assertNoLeak(out, key);
      assert.match(out, /using .* for the call/);
    }
  });

  it('英数字が直接付いた既知形式のトークンも伏せ、通常語は誤検出しない（AO-025 レビュー R4-2 / R4-3）', () => {
    const embedded = [
      ['buildghp_', 'Z'.repeat(36)],
      ['build_ghp_', 'A'.repeat(36)],
      ['xgithub_pat_', 'B'.repeat(30)],
      ['build', 'AKIA' + 'ABCDEFGHIJKLMNOP'],
      ['build_', 'AKIA' + 'ABCDEFGHIJKLMNOP' + 'V2'],
      ['build', 'xoxb-' + '1'.repeat(10) + '-' + 'q'.repeat(24)],
      ['build', 'eyJ' + 'q'.repeat(10) + '.eyJ' + 'r'.repeat(10) + '.' + 's'.repeat(10)],
      ['x', 'AIza' + 'C'.repeat(35)],
      ['build', 'sk-ant-' + 'D'.repeat(20)],
      ['build', 'sk-' + 'E'.repeat(48)],
    ] as const;
    for (const [prefix, token] of embedded) {
      const out = redactText(`id ${prefix}${token} end`);
      assertNoLeak(out, token);
      assert.match(out, /^id .* end$/);
    }
    for (const word of ['task-implementation', 'laughs_and_more', 'heyJude', 'throughput_check', 'ask-the-user']) {
      assert.equal(redactText(word), word, word);
    }
  });

  it('PEM 秘密鍵ブロック（途中で切れたものを含む）を伏せる', () => {
    const pem = ['-----BEGIN RSA PRIVATE KEY-----', 'MIIEpAIBAAKCAQEAxxxxSECRETBODYxxxx', 'yyyyMORESECRETLINEyyyy', '-----END RSA PRIVATE KEY-----'].join('\n');
    const out = redactText(`before\n${pem}\nafter`);
    assertNoLeak(out, 'SECRETBODY', 'MORESECRETLINE', 'BEGIN RSA');
    assert.match(out, /before/);
    assert.match(out, /after/);

    for (const label of ['OPENSSH PRIVATE KEY', 'PRIVATE KEY', 'EC PRIVATE KEY', 'PGP PRIVATE KEY BLOCK']) {
      const block = `-----BEGIN ${label}-----\nBODYSECRET\n-----END ${label}-----`;
      assertNoLeak(redactText(block), 'BODYSECRET');
    }
    assertNoLeak(redactText('-----BEGIN PRIVATE KEY-----\nTRUNCATEDSECRET'), 'TRUNCATEDSECRET');
  });

  it('メールアドレスを伏せる', () => {
    const out = redactText('contact first.last+tag@example.co.jp or admin@corp.example.com now');
    assertNoLeak(out, 'first.last', 'admin@', 'example.co.jp');
    assert.match(out, /contact .* or .* now/);
  });

  it('Unix / macOS / Windows / WSL のユーザーホームパスを伏せる', () => {
    const cases: [string, string][] = [
      ['/home/alice/project/src/index.ts', 'alice'],
      ['/Users/bob/Library/Application Support/x', 'bob'],
      ['C:\\Users\\Carol\\AppData\\Local\\Temp\\x.log', 'Carol'],
      ['C:/Users/Dave/Documents/x', 'Dave'],
      ['c:\\\\Users\\\\Erin\\\\x (json-escaped)', 'Erin'],
      ['/mnt/c/Users/Frank/work/repo', 'Frank'],
      ['/mnt/d/Users/Grace/work', 'Grace'],
      ['\\\\wsl$\\Ubuntu\\home\\heidi\\dev', 'heidi'],
      ['\\\\wsl.localhost\\Ubuntu\\home\\ivan\\dev', 'ivan'],
      ['/root/.ssh/config', 'root'],
      ['C:\\Users\\Judy Smith\\Desktop', 'Judy'],
    ];
    for (const [input, user] of cases) {
      const out = redactText(`error at ${input}`);
      assertNoLeak(out, user);
      assert.match(out, /<HOME>/, input);
    }
    assert.match(redactText('/home/alice/project/src/index.ts'), /^<HOME>\/project\/src\/index\.ts$/);
    assert.match(redactText('/mnt/c/Users/Frank/work/repo'), /^<HOME>\/work\/repo$/);
  });

  it('ユーザーホームでない一般のパスは保持する', () => {
    const text = 'see /usr/local/bin/node and ./src/core/redact.ts and /var/log/syslog';
    assert.equal(redactText(text), text);
  });

  it('UUID と 32 文字以上の 16 進文字列を伏せる', () => {
    const uuid = '123e4567-e89b-12d3-a456-426614174000';
    const hex = 'a'.repeat(32);
    const sha = 'deadbeef'.repeat(8);
    const out = redactText(`run ${uuid} id ${hex} digest ${sha} short abcdef12`);
    assertNoLeak(out, uuid, hex, sha);
    assert.match(out, /short abcdef12/);
    assertNoLeak(redactText(uuid.toUpperCase()), uuid.toUpperCase());
  });

  it('hashIdempotencyKey の出力（idk_<32 hex>）は伏せ字化で壊れない', () => {
    const hashed = hashIdempotencyKey('run-1/task-1/attempt-1');
    assert.equal(redactText(`key=${hashed}`), `key=${hashed}`);
    assert.equal(redactText(hashed), hashed);
  });

  it('冪等: 二重に適用しても結果が変わらない', () => {
    const samples = [
      'Authorization: Bearer abcSECRET123',
      'Cookie: a=1; b=2',
      'log COOKIE: sid=First; pref=LeakCookie',
      '{"client_secret":\n "LeakJson"}',
      'Proxy-Authorization: basic "first\nLeakBasic"',
      `password='hunter2' client_secret=zzz123 {"token":"tttSECRET"}`,
      'mail me@example.com at /home/alice/x with 123e4567-e89b-12d3-a456-426614174000',
      'Bearer "quoted\nmultiline"',
      '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----',
      'https://u:p@host.example/x',
      '--password cliPW',
    ];
    for (const sample of samples) {
      const once = redactText(sample);
      assert.equal(redactText(once), once, sample);
    }
  });

  it('HIGH-1 回帰: 大文字 COOKIE・改行挟み JSON・空行入り JSON・部分伏せ字 Cookie・折り返し Cookie・引用内改行 Cookie・小文字 basic をすべて伏せる', () => {
    const probes: [string, string[]][] = [
      ['log COOKIE: sid=First; pref=LeakCookie', ['First', 'LeakCookie']],
      ['{"client_secret":\n "LeakJson"}', ['LeakJson']],
      ['{"client_secret":\n\n "DoubleNlProbe"}', ['DoubleNlProbe']],
      ['Proxy-Authorization: basic "first\nLeakBasic"', ['first', 'LeakBasic']],
      ['req Proxy-Authorization: basic "first\nLeakBasicInline"', ['first', 'LeakBasicInline']],
      ['Cookie: [REDACTED]; pref=CookieProbe', ['CookieProbe']],
      ['log COOKIE: sid=first;\n pref=FoldedProbe', ['first', 'FoldedProbe']],
      ['Cookie: sid="abc\nQuotedProbe"; pref=More', ['abc', 'QuotedProbe', 'More']],
      [JSON.stringify('{"client_secret":\n\n "StringifiedDoubleNl"}'), ['StringifiedDoubleNl']],
      ['{"client_secret"\n: "PreColonNl"}', ['PreColonNl']],
      [JSON.stringify(JSON.stringify({ client_secret: 'TabJsonSecret' }, null, '\t')), ['TabJsonSecret']],
      [JSON.stringify('{\n"client_secret": "AfterNlKeySecret"}'), ['AfterNlKeySecret']],
      [JSON.stringify('{"a":1,\n"client_secret"\n:\n"MultiNlKeySecret"}'), ['MultiNlKeySecret']],
      ['\\ttoken=EscTabTokenSecret', ['EscTabTokenSecret']],
      ['{"client_secret":\\u000a"UnicodeNlSecret"}', ['UnicodeNlSecret']],
      ['\\token=R6Leak1', ['R6Leak1']],
      ['C:\\app\\token=R6Leak2', ['R6Leak2']],
      ['\\refresh_token=R6Leak3', ['R6Leak3']],
      ['"\\token": "R6Leak4"', ['R6Leak4']],
    ];
    for (const [sample, forbidden] of probes) {
      const once = redactText(sample);
      assertNoLeak(once, ...forbidden);
      assert.equal(redactText(once), once, `idempotent: ${sample}`);
    }
  });

  it('R5-LOW-1 / R6-LOW-1 回帰: \\n や \\ の大量連続入力（値中含む・100,000 文字）でも線形時間（< 500ms）で完了する', () => {
    for (const payload of [
      '\\n'.repeat(50_000),
      '\\'.repeat(100_000),
      `token=${'\\'.repeat(100_000)}x`,
      `token=a${'\\'.repeat(100_000)}x`,
      `"token":${'\\'.repeat(100_000)}"x`,
    ]) {
      const started = performance.now();
      redactText(payload);
      const elapsed = performance.now() - started;
      assert.ok(elapsed < 500, `expected linear time (<500ms), got ${elapsed.toFixed(1)}ms`);
    }
  });

  it('秘密を含まない文章は変更しない', () => {
    const text = 'The build finished in 12s: 3 passed, 0 failed. See docs/specs/AO-004-task-analysis-and-modes.md §4.2.';
    assert.equal(redactText(text), text);
  });
});

describe('redactValue', () => {
  it('秘密キーの値を（型を問わず）全置換し、文字列は自由文として伏せる', () => {
    const input = {
      client_secret: 'csSECRET',
      'Proxy-Authorization': 'Bearer proxySECRET',
      'X-ApiKey': 'xkSECRET',
      password: 12345,
      nested: { refreshToken: 'rtSECRET', note: 'password=inlineSECRET and mail a@b.example', list: ['Cookie: s=1; t=2', 'ok'] },
      count: 7,
      flag: true,
      nothing: null,
      token: null,
    };
    const out = redactValue(input) as Record<string, any>;
    const json = JSON.stringify(out);
    assertNoLeak(json, 'csSECRET', 'proxySECRET', 'xkSECRET', '12345', 'rtSECRET', 'inlineSECRET', 'a@b.example', 's=1');
    assert.equal(out.client_secret, '[REDACTED]');
    assert.equal(out.password, '[REDACTED]');
    assert.equal(out.nested.refreshToken, '[REDACTED]');
    assert.equal(out.count, 7);
    assert.equal(out.flag, true);
    assert.equal(out.nothing, null);
    assert.equal(out.token, null, 'null は秘密を含まないためそのまま');
    assert.equal(out.nested.list[1], 'ok');
  });

  it('入力を変更しない', () => {
    const input = { password: 'abc', list: [{ secret: 'x' }] };
    const copy = structuredClone(input);
    redactValue(input);
    assert.deepEqual(input, copy);
  });

  it('循環参照を安全に処理する', () => {
    const a: Record<string, unknown> = { name: 'a', password: 'cycleSECRET' };
    const b: Record<string, unknown> = { name: 'b', parent: a };
    a.child = b;
    a.self = a;
    const arr: unknown[] = [a];
    arr.push(arr);
    a.arr = arr;

    const out = redactValue(a) as Record<string, any>;
    assert.equal(out.self, '[Circular]');
    assert.equal(out.child.parent, '[Circular]');
    assert.equal(out.arr[1], '[Circular]');
    assertNoLeak(JSON.stringify(out), 'cycleSECRET');
  });

  it('同じオブジェクトを複数箇所で共有していても（循環でなければ）両方を処理する', () => {
    const shared = { note: 'token=sharedSECRET' };
    const out = redactValue({ x: shared, y: shared }) as Record<string, any>;
    assertNoLeak(JSON.stringify(out), 'sharedSECRET');
    assert.notEqual(out.y, '[Circular]');
  });

  it('Error は name と伏せ字化済み message のみにし、スタック・独自プロパティを持ち込まない', () => {
    const error = Object.assign(new Error('failed with password=errSECRET'), { stderr: 'raw Authorization: Bearer stderrSECRET', code: 'E_X' });
    const out = redactValue({ error }) as Record<string, any>;
    assert.deepEqual(Object.keys(out.error).sort(), ['message', 'name']);
    assertNoLeak(JSON.stringify(out), 'errSECRET', 'stderrSECRET');
    assert.deepEqual(summarizeError(error), { name: 'Error', message: 'failed with password=[REDACTED]' });
    assert.deepEqual(summarizeError('plain Bearer stringSECRET'), { name: 'NonError', message: 'plain Bearer [REDACTED]' });
  });

  it('Date / Map / Set / BigInt / 関数 / __proto__ キーを安全に扱う', () => {
    const polluted = JSON.parse('{"__proto__": {"polluted": true}, "ok": 1}') as unknown;
    const out = redactValue({
      at: new Date('2026-12-18T00:00:00.000Z'),
      map: new Map([['password', 'mapSECRET'], ['k', 'v']]),
      set: new Set(['a', 'token=setSECRET']),
      big: 10n,
      fn: () => 1,
      polluted,
    }) as Record<string, any>;
    assert.equal(out.at, '2026-12-18T00:00:00.000Z');
    assert.equal(out.map.password, '[REDACTED]');
    assert.equal(out.map.k, 'v');
    assert.deepEqual(out.set[0], 'a');
    assert.equal(out.big, 10n);
    assert.equal(out.fn, undefined);
    assertNoLeak(JSON.stringify({ ...out, big: undefined }), 'mapSECRET', 'setSECRET');
    assert.equal(({} as Record<string, unknown>).polluted, undefined, 'Object.prototype を汚染しない');
    assert.equal(Object.getPrototypeOf(out.polluted), Object.prototype);
  });

  it('キー名に埋め込まれた秘密も伏せる', () => {
    const out = redactValue({ 'sk-ant-api03-AbCdEfGhIjKlMn': 1 }) as Record<string, unknown>;
    assertNoLeak(Object.keys(out).join(','), 'AbCdEfGhIjKlMn');
  });
});

describe('hashIdempotencyKey', () => {
  it('決定的で、形式は idk_<32 hex>', () => {
    const a = hashIdempotencyKey('run-1/task-1/attempt-1');
    assert.match(a, /^idk_[0-9a-f]{32}$/);
    assert.equal(hashIdempotencyKey('run-1/task-1/attempt-1'), a);
  });

  it('SHA-256 の先頭 128 ビットで、元の文字列を含まない（不可逆）', () => {
    const raw = 'Bearer topSECRET-run-9/task-9/attempt-9';
    const hashed = hashIdempotencyKey(raw);
    assert.equal(hashed, `idk_${createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 32)}`);
    assertNoLeak(hashed, 'topSECRET', 'run-9', 'task-9', 'Bearer');
  });

  it('異なる入力は異なるハッシュになり、一意性を保つ', () => {
    const inputs = ['a', 'b', 'a ', 'A', 'run-1/task-1/attempt-1', 'run-1/task-1/attempt-2', 'run-1/task-2/attempt-1', '', '0', 'ａ'];
    const hashes = new Set(inputs.map(hashIdempotencyKey));
    assert.equal(hashes.size, inputs.length);
  });

  it('ハッシュ形式を装った生キーも例外なくハッシュ化し、生文字列の保存・衝突を防ぐ（H2）', () => {
    const spoofed = `idk_${'a'.repeat(32)}`;
    const hashed = hashIdempotencyKey(spoofed);
    assert.match(hashed, /^idk_[0-9a-f]{32}$/);
    assert.notEqual(hashed, spoofed);
    const first = hashIdempotencyKey('x');
    assert.notEqual(hashIdempotencyKey(first), first);
    const upper = `idk_${'A'.repeat(32)}`;
    assert.notEqual(hashIdempotencyKey(upper), upper);
    const short = `idk_${'a'.repeat(31)}`;
    assert.notEqual(hashIdempotencyKey(short), short);
  });

  it('H1 回帰: 複数行引用 Bearer・引用付きインライン Cookie・三重 JSON エスケープを伏せる', () => {
    const multilineBearer = 'Authorization: Bearer "first\nSYNTHtail"';
    assertNoLeak(redactText(multilineBearer), 'first', 'SYNTHtail');

    const inlineCookie = 'log Cookie: sid="SYNTHsid"; pref=SYNTHpref';
    assertNoLeak(redactText(inlineCookie), 'SYNTHsid', 'SYNTHpref');

    const tripleJson = JSON.stringify(JSON.stringify(JSON.stringify({ client_secret: 'SYNTHtriple' })));
    assertNoLeak(redactText(tripleJson), 'SYNTHtriple');
  });
});

describe('sanitizeWhitelistedRecord', () => {
  it('許可していないフィールド（生の stderr 等）を落とす', () => {
    const input = {
      status: 'FAILED',
      failureKind: 'unknown',
      stderr: 'Authorization: Bearer rawSTDERRSECRET\n at /home/alice/x',
      error: new Error('boom password=errSECRET'),
      extra: { anything: 1 },
    };
    const out = sanitizeWhitelistedRecord(input, ['status', 'failureKind']);
    assert.deepEqual(out, { status: 'FAILED', failureKind: 'unknown' });
    assert.ok(!('stderr' in out));
    assert.ok(!('error' in out));
    assert.ok(!('extra' in out));
  });

  it('許可したフィールドの値にも伏せ字化を適用する', () => {
    const input = {
      summary: 'call failed: client_secret=sumSECRET at /Users/bob/x, contact bob@example.com',
      detail: { token: 'detailSECRET', note: 'Cookie: a=1; b=2' },
      password: 'allowedButSecret',
      count: 3,
      missing: undefined,
    };
    const out = sanitizeWhitelistedRecord(input, ['summary', 'detail', 'password', 'count']);
    assertNoLeak(JSON.stringify(out), 'sumSECRET', 'bob', 'detailSECRET', 'a=1', 'allowedButSecret');
    assert.equal(out.password, '[REDACTED]');
    assert.equal(out.count, 3);
  });

  it('入力に存在しない許可キーは出力に現れず、プロトタイプのキーは拾わない', () => {
    const input: Record<string, unknown> = { a: 1 };
    const out = sanitizeWhitelistedRecord(input, ['a', 'b', 'toString', '__proto__']);
    assert.deepEqual(Object.keys(out), ['a']);
  });

  it('入力を変更しない', () => {
    const input = { a: 'password=x', b: 'keep' };
    const copy = structuredClone(input);
    sanitizeWhitelistedRecord(input, ['a']);
    assert.deepEqual(input, copy);
  });
});

describe('AO-016 R3-2: 外部観測値の共通サニタイザ（sanitizeObservedValue / sanitizeObservedRoute）', () => {
  const MARKER = 'OBSERVEDMARKER77abcdef0123456789';
  const allowed = new Set(['provider-a', 'model-a', 'high']);

  it('許可リストに完全一致する識別子だけ平文、それ以外は決定的な obs_<32 hex>（元の値を含まない）', () => {
    assert.equal(sanitizeObservedValue('provider-a', allowed), 'provider-a');
    const hashed = sanitizeObservedValue(MARKER, allowed);
    assert.match(hashed, /^obs_[0-9a-f]{32}$/);
    assert.ok(!hashed.includes(MARKER));
    assert.equal(hashed, sanitizeObservedValue(MARKER, allowed), '同じ値は同じ ID（不一致の追跡ができる）');
    assert.notEqual(hashed, sanitizeObservedValue(`${MARKER}2`, allowed));
    assert.equal(hashed, hashObservedValue(MARKER));
  });

  it('部分一致・大文字小文字違い・前後の空白は平文にしない（完全一致のみ）', () => {
    for (const near of ['Provider-a', 'provider-a ', ' provider-a', 'provider-a::model-a', 'provider']) {
      assert.match(sanitizeObservedValue(near, allowed), /^obs_[0-9a-f]{32}$/, near);
    }
  });

  it('文字列でない・空の値は固定コード unrecognized', () => {
    for (const bad of [undefined, null, 42, {}, '', ['provider-a']]) assert.equal(sanitizeObservedValue(bad, allowed), UNRECOGNIZED_OBSERVED);
  });

  it('既に obs_ の形をしている値も平文では通さない（形式の偽装で素通りさせない）', () => {
    const forged = `obs_${'a'.repeat(32)}`;
    assert.notEqual(sanitizeObservedValue(forged, allowed), forged);
  });

  it('sanitizeObservedRoute: provider / model / effort をまとめて無害化し、effort は与えられたときだけ含める', () => {
    assert.deepEqual(sanitizeObservedRoute({ providerInstanceId: 'provider-a', modelId: 'model-a', reasoningEffort: 'high' }, allowed), {
      providerInstanceId: 'provider-a',
      modelId: 'model-a',
      reasoningEffort: 'high',
    });
    const safe = sanitizeObservedRoute({ providerInstanceId: MARKER, modelId: MARKER }, allowed);
    assert.deepEqual(Object.keys(safe), ['providerInstanceId', 'modelId']);
    assert.ok(!JSON.stringify(safe).includes(MARKER));
  });
});
