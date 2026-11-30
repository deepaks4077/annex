import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { scanSecrets } from '../scripts/release-check.ts';
import { redactedJson } from '../src/runtime/log.ts';
import { looksLikeSecret, redactSecrets } from '../src/runtime/secret-patterns.ts';

const sharedShapes = [
  /sk-or-v1-[A-Za-z0-9-]{20,}/g,
  /sk-ant-[A-Za-z0-9_-]{20,}/g,
  /\bsk-(?:proj-)?[A-Za-z0-9]{32,}/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:api[_-]?key|secret|token|password)\s*[:=]\s*['"][A-Za-z0-9_+/=-]{32,}['"]/gi,
];

const runtimeOnlyShapes = [
  /([?&]launch=)[^\s&#"']+/gi,
  /(alexagent_session(?:_\d+)?=)[^\s;"']+/gi,
  /\bsk-(?:or-v1-|ant-[a-z0-9]*-?|proj-|svcacct-)?[A-Za-z0-9_-]{16,}/g,
  /\btf[-_][A-Za-z0-9_-]{16,}/g,
  /-----BEGIN PGP PRIVATE KEY BLOCK-----/g,
  /\b[a-f0-9]{64}\b/gi,
  /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g,
];

// Each design example specifies both the refusal decision and the exact log text.
const basic = Buffer.from('FAKE:FAKE').toString('base64');
const sanctum = '14|FAKE0123FAKE0123FAKE0123FAKE0123FAKE0123be4d0856';
const quotedKey = String.raw`FAKE_BEGIN]}) ,; | \"TESTKEY_END`;
const quotedKeyHeader = 'X-API-Key: "' + quotedKey + '"';
const foldedDigest =
  'Authorization: Digest username =\r\n  "FAKE_USERNAME", response = "FAKE_RESPONSE"';
const foldedToken =
  "Authorization: Token token\r\n  = TESTKEY_TOKEN\r\n  , nonce \r\n  =\r\n\t'FAKE_NONCE:TESTKEY_SUFFIX'";
const foldedRealm =
  'Authorization: Digest realm="Internal services\r\n  Region: East", response="FAKE_REGION_RESPONSE"\r\n  X-API-Key: TESTKEY_NEXT';
const foldedRealmRedacted = 'Authorization: Digest [redacted]\r\n  X-API-Key: [redacted]';
const quotedLabelProse = [
  'In examples, write "X-API-Key:" as the header name.',
  'Write "X-API-Key:" before "the value" in examples.',
  String.raw`Write \"X-API-Key:\" before \"the value\" in examples.`,
  'X-API-Key: "as the header name.',
  'In examples, write `X-API-Key:` as the header name.',
  'Use the ‘X-API-Key:’ label in examples.',
  'Use the “X-API-Key:” label in examples.',
] as const;
const quoteFallbackFixtures = [
  [
    'Authorization: Bearer "' + sanctum,
    'Authorization: Bearer "[redacted]',
    [sanctum, sanctum.slice(3)],
  ],
  [
    'Authorization: Bearer "\r\n  ' + sanctum,
    'Authorization: Bearer "\r\n  [redacted]',
    [sanctum, sanctum.slice(3)],
  ],
  ['Authorization: Basic "' + basic, 'Authorization: Basic "[redacted]', [basic]],
  ['Bearer "' + sanctum, 'Bearer "[redacted]', [sanctum, sanctum.slice(3)]],
  ['X-API-Key: "TESTKEY_SHORT', 'X-API-Key: "[redacted]', ['TESTKEY_SHORT']],
  ['Authorization: Token token="TESTKEY_FAKE', 'Authorization: Token [redacted]', ['TESTKEY_FAKE']],
] as const;
const delimitedValueFixtures = [
  ['`X-API-Key`: `TESTKEY_FAKE`', '`X-API-Key`: `[redacted]`', ['TESTKEY_FAKE']],
  ['“X-API-Key”: ‘TESTKEY_FAKE’', '“X-API-Key”: ‘[redacted]’', ['TESTKEY_FAKE']],
  ['Authorization: Basic “' + basic + '”', 'Authorization: Basic [redacted]', [basic]],
] as const;
const dressedHeaderProse = [
  'For `X-API-Key`: ask me before including it in a command.',
  'For “X-API-Key”: ask me first.',
  'For API examples, include **X-API-Key:** and leave its value blank.',
  'X-API-Key: — include the header name in examples and leave the value blank.',
  'In HTTP examples, use `Authorization: Bearer <token>` as a placeholder.',
  'X-API-Key: ${API_KEY}',
  'Authorization: Basic {FAKE_TEMPLATE}',
  'Authorization: Bearer {{FAKE_TEMPLATE}}',
  'Authorization: Token $FAKE_TOKEN',
  'Authorization: Bearer "<TESTKEY_TEMPLATE>"',
  String.raw`\"Authorization\": \"Bearer <TESTKEY_TEMPLATE>\"`,
  'Bearer\r\n <TESTKEY_TEMPLATE>',
  'X-API-Key: …',
  'X-API-Key: ...',
  'X-API-Key: xXxX',
  'Authorization: Bearer abcdefghij',
  'Authorization: Basic lowercase); some context',
  'X-API-Key: Capitalised',
  'X-API-Key: — Ask.',
  'X-API-Key: Ask-',
] as const;
const dressedHeaderSecrets = [
  ['`Authorization:` Basic ' + basic, '`Authorization:` Basic [redacted]', [basic]],
  [
    'use `Authorization: Bearer sk-FAKE0123`',
    'use `Authorization: Bearer [redacted]`',
    ['sk-FAKE0123'],
  ],
  ['X-API-Key: FAKE_KEY_123', 'X-API-Key: [redacted]', ['FAKE_KEY_123']],
  [
    '**_‘Authorization’_**: — Basic (FAKE_CREDENTIAL)',
    '**_‘Authorization’_**: — Basic ([redacted])',
    ['FAKE_CREDENTIAL'],
  ],
  ['X-API-Key: —\r\n  [fake.key]', 'X-API-Key: —\r\n  [[redacted]]', ['fake.key']],
  [
    '`X-API-Key:` TESTKEY_FAKE and `keep this`',
    '`X-API-Key:` [redacted] and `keep this`',
    ['TESTKEY_FAKE'],
  ],
  [
    'Authorization: "Basic" TESTKEY_FAKE and "keep this"',
    'Authorization: "Basic" [redacted] and "keep this"',
    ['TESTKEY_FAKE'],
  ],
  [
    'X-API-Key:" TESTKEY_FAKE with ] and | inside"',
    'X-API-Key:"[redacted]"',
    ['TESTKEY_FAKE', 'with ] and | inside'],
  ],
  [
    'Authorization: Bearer **X-API-Key:** TESTKEY_NEXT',
    'Authorization: Bearer **X-API-Key:** [redacted]',
    ['TESTKEY_NEXT'],
  ],
] as const;

const copiedHeaders = (event: string, value: string) =>
  JSON.stringify({ event, headers: JSON.stringify({ Authorization: value }) });
// This synthetic user/password pair encodes as a capitalised word shorter than 20 characters.
const capitalisedBasic = Buffer.from('F:fjx').toString('base64url');
const oauthParameters = [
  ['realm', 'FAKE_REALM'],
  ['oauth_consumer_key', 'FAKE_CONSUMER'],
  ['oauth_token', 'TESTKEY_ACCESS_TOKEN'],
  ['oauth_signature_method', 'PLAINTEXT'],
  ['oauth_signature', 'FAKE_CLIENT_SECRET%26TESTKEY_TOKEN_SECRET'],
] as const;
const schemeCredentialFixtures = [
  ...[
    'bmljazpqamclamxpakluajdmaioqbmdm',
    'bmljazrpamclamxp', // The synthetic pair nick:éjg%jli, encoded as Latin-1.
    capitalisedBasic,
    capitalisedBasic + '=',
    Buffer.from('F:fjk~').toString('base64'),
    Buffer.from('F:fjk~').toString('base64url'),
  ].map(
    (token) =>
      ['Authorization: Basic ' + token, 'Authorization: Basic [redacted]', [token]] as const,
  ),
  [
    copiedHeaders('x', 'Basic ' + capitalisedBasic),
    copiedHeaders('x', 'Basic [redacted]'),
    [capitalisedBasic],
  ],
  [
    'Authorization: Bearer abcdefghijklmnopqrstuvwxyz',
    'Authorization: Bearer [redacted]',
    ['abcdefghijklmnopqrstuvwxyz'],
  ],
  [
    'Authorization: tOkEn abcdefghijklmnopqrst',
    'Authorization: tOkEn [redacted]',
    ['abcdefghijklmnopqrst'],
  ],
  ...(
    [
      [
        'Negotiate',
        'YIIGFAKEhgYrBgEFBQKgggX2MIIF8qAwMC4GCSqGSIb3EgECAgYJKoZIgvcSAQICBgorBgEEAYI3AgIeBgorBgEEAYI3AgIKooIFvASCBbhgggW0BgkqhkiG9xIBAgIBAG4=',
      ],
      ['Negotiate', 'TESTKEYabcdefghijklmnopqrstuv'],
      ['Negotiate', 'qrstuvwxyzabcdefghij'],
      ['NTLM', 'TlRMTVNTUAABAAAAB4IIogAAAAAAAAAAAAAAAAAAAAAGAbEdAAAADw=='],
      ['AWS4-HMAC-SHA256', 'Credential=FAKEKEY123/20261130/us-east-1/s3/aws4_request'],
    ] as const
  ).map(
    ([scheme, token]) =>
      [
        `Authorization: ${scheme} ${token}`,
        `Authorization: ${scheme} [redacted]`,
        [token],
      ] as const,
  ),
  ...[' ', '\r\n  '].map(
    (separator) =>
      [
        'Authorization: OAuth ' +
          oauthParameters.map(([name, value]) => name + '="' + value + '"').join(',' + separator),
        'Authorization: OAuth [redacted]',
        oauthParameters.map(([, value]) => value),
      ] as const,
  ),
  [
    'Authorization: example-auth realm=FAKE_REALM, nonce="TESTKEY_NONCE"',
    'Authorization: example-auth [redacted]',
    ['FAKE_REALM', 'TESTKEY_NONCE'],
  ],
] as const;
const schemeProse = [
  'Authorization: Basic access is enough…',
  'Authorization: Basic purchases need my approval.',
  'Authorization: Basic Rjpmanh', // Noncanonical trailing bits for the synthetic pair.
  'Authorization: Basic ' + Buffer.from('F:fjk\x1a').toString('base64'),
  'Authorization: Basic ' + Buffer.from('Fjkjks').toString('base64'),
  'Authorization: Basic ' + Buffer.from('nick:\x9ejg%jli', 'latin1').toString('base64'),
  'Authorization: Bearer abcdefghijklmnopqrs',
  'Authorization: abcdefghijklmnopqrstuvwxyz',
  'Authorization: Please ask me…',
  'Authorization: Please re-check before enabling anything.',
  'Authorization: Require two-factor authentication.',
  'Authorization: Telecommunications purchases need my approval.',
  'X-API-Key: Negotiate qrstuvwxyzabcdefghij',
  'X-API-Key: read-only access is enough.',
] as const;
const rawDiagnosticKey = 'FAKE' + '0123456789abcd'.repeat(2);
const rawDiagnostic = 'Authorization: ' + rawDiagnosticKey + ' status=401';
const redactedDiagnostic = 'Authorization: [redacted] status=401';
const rawDiagnosticFixtures = [
  [rawDiagnostic, redactedDiagnostic, [rawDiagnosticKey]],
  [
    'Authorization: ' + rawDiagnosticKey + '\r\n  status=401',
    'Authorization: [redacted]\r\n  status=401',
    [rawDiagnosticKey],
  ],
  [
    JSON.stringify({ msg: rawDiagnostic }),
    JSON.stringify({ msg: redactedDiagnostic }),
    [rawDiagnosticKey],
  ],
  [
    'Authorization: ' + rawDiagnosticKey + ' FAKE_SECOND_TOKEN',
    'Authorization: [redacted] [redacted]',
    [rawDiagnosticKey, 'FAKE_SECOND_TOKEN'],
  ],
  [
    'Authorization: ' + rawDiagnosticKey + ' realm=FAKE_REALM, nonce="TESTKEY_NONCE"',
    'Authorization: [redacted] [redacted]',
    [rawDiagnosticKey, 'FAKE_REALM', 'TESTKEY_NONCE'],
  ],
] as const;
const nestedBearer = copiedHeaders('x', 'Bearer ' + sanctum);
const nestedBasic = copiedHeaders('x', 'Basic ' + basic);
const diagnostic = copiedHeaders('Request failed', 'Bearer ' + sanctum);
const nestedHeaderFixtures = [
  {
    input: nestedBearer,
    expected: copiedHeaders('x', 'Bearer [redacted]'),
    credentials: [sanctum, sanctum.slice(3)],
  },
  {
    input: nestedBasic,
    expected: copiedHeaders('x', 'Basic [redacted]'),
    credentials: [basic],
  },
  {
    input: diagnostic,
    logInput: { msg: diagnostic },
    expected: { msg: copiedHeaders('Request failed', 'Bearer [redacted]') },
    credentials: [sanctum, sanctum.slice(3)],
  },
  {
    input: JSON.stringify({ msg: nestedBasic }),
    expected: JSON.stringify({ msg: copiedHeaders('x', 'Basic [redacted]') }),
    credentials: [basic],
  },
  {
    input: JSON.stringify(JSON.stringify('Bearer ' + sanctum)),
    expected: JSON.stringify(JSON.stringify('Bearer [redacted]')),
    credentials: [sanctum, sanctum.slice(3)],
  },
] as const;
const fakeOpenRouter = 'sk-or-v1-FAKE0123456789abcdef0123456789abcdef';
const overlap = '?launch=' + fakeOpenRouter;
const exampleHeaders = [
  [
    'short Basic',
    'Authorization: Basic ' + basic,
    true,
    'Authorization: Basic [redacted]',
    [basic],
  ],
  [
    'short Bearer',
    'Authorization: Bearer FAKE123',
    true,
    'Authorization: Bearer [redacted]',
    ['FAKE123'],
  ],
  [
    'Token parameter',
    'Authorization: Token token="TESTKEY_FAKE"',
    true,
    'Authorization: Token [redacted]',
    ['TESTKEY_FAKE'],
  ],
  [
    'Digest parameters',
    'Authorization: Digest username="FAKE", response="FAKE_RESPONSE"',
    true,
    'Authorization: Digest [redacted]',
    ['FAKE', 'FAKE_RESPONSE'],
  ],
  [
    'adjacent indented headers',
    'Headers:\r\n  Authorization: Basic\r\n  X-API-Key: TESTKEY_SHORT',
    true,
    'Headers:\r\n  Authorization: Basic\r\n  X-API-Key: [redacted]',
    ['TESTKEY_SHORT'],
  ],
  [
    'adjacent unindented headers',
    'Authorization:\r\nX-API-Key: FAKE_OPENROUTER_HEADER_12345',
    true,
    'Authorization:\r\nX-API-Key: [redacted]',
    ['FAKE_OPENROUTER_HEADER_12345'],
  ],
  ['folded Bearer', 'Bearer\r\n TESTKEY_FOLDED', true, 'Bearer\r\n [redacted]', ['TESTKEY_FOLDED']],
  [
    'bare Bearer key',
    'Bearer FAKE0123456789abcdef',
    true,
    'Bearer [redacted]',
    ['FAKE0123456789abcdef'],
  ],
  ['Authorization prose', 'Authorization: Please ask me before making purchases.', false, null],
  [
    'Authorization prose with a long word',
    'Authorization: Telecommunications purchases need my approval.',
    false,
    null,
  ],
  ['preauthorization with Basic', 'Preauthorization: Basic documentation is enough.', false, null],
  [
    'preauthorization with token',
    'Preauthorization: token is required before billing.',
    false,
    null,
  ],
  ['bearer of good news', 'I am the bearer of good news.', false, null],
  ['bearer responsibilities', 'Keep the bearer responsibilities section short.', false, null],
  ['bare bearer in folded prose', 'The bearer of\n  this message is Alex.', false, null],
  ['empty launch link', 'Use ?launch= for the launch parameter.', false, null],
  ['Basic purchases prose', 'Authorization: Basic purchases need my approval.', false, null],
  [
    'Basic access prose',
    'Authorization: Basic access is enough. Ask before making changes.',
    false,
    null,
  ],
  [
    'Basic in JSON',
    JSON.stringify({ h: 'Authorization: Basic ' + basic, x: 1 }),
    true,
    '{"h":"Authorization: Basic [redacted]","x":1}',
    [basic],
  ],
  [
    'credential-shaped Bearer at end of line',
    'Authorization: Bearer FAKEabcdefghij',
    true,
    'Authorization: Bearer [redacted]',
    ['FAKEabcdefghij'],
  ],
  [
    'explicit Sanctum token',
    'Authorization: Bearer ' + sanctum,
    true,
    'Authorization: Bearer [redacted]',
    [sanctum.slice(3)],
  ],
  ['bare Sanctum token', 'Bearer ' + sanctum, true, 'Bearer [redacted]', [sanctum.slice(3)]],
  [
    'Sanctum token before a log field separator',
    'Authorization: Bearer ' + sanctum + ' | request finished',
    true,
    'Authorization: Bearer [redacted] | request finished',
    [sanctum.slice(3)],
  ],
] as const;

test.each(
  exampleHeaders.map(([name, input, secret, expected]) => [name, input, secret, expected] as const),
)('credential example: %s', (_name, input, secret, expected) => {
  expect(looksLikeSecret(input)).toBe(secret);
  expect(redactedJson(input)).toBe(JSON.stringify(expected ?? input));
});

test('redaction merges overlapping matches and is idempotent across combined examples', () => {
  expect(redactedJson(overlap)).toBe(JSON.stringify('?launch=[redacted]'));
  for (const separator of ['\n', '\r\n', ' | ', ' ']) {
    for (const [, input] of exampleHeaders) {
      for (const [, other] of exampleHeaders) {
        const once = redactSecrets(input + separator + overlap + separator + other);
        expect(redactSecrets(once)).toBe(once);
      }
    }
  }
});

const rawAuthorization = [
  ['Authorization: FAKE0123456789abcdef', 'Authorization: [redacted]', ['FAKE0123456789abcdef']],
  ['Authorization: ' + sanctum, 'Authorization: [redacted]', [sanctum.slice(3)]],
  [
    'Authorization: Basic aBc followed by context',
    'Authorization: Basic [redacted] followed by context',
    ['aBc'],
  ],
  [
    'Authorization: Basic fake1); some context',
    'Authorization: Basic [redacted]); some context',
    ['fake1'],
  ],
  [
    'Authorization: Basic "TESTKEY | quoted"',
    'Authorization: Basic [redacted]',
    ['TESTKEY', 'quoted'],
  ],
  [
    '"Authorization": "Token FAKE", "X-API-Key": "TESTKEY"',
    '"Authorization": "Token [redacted]", "X-API-Key": "[redacted]"',
    ['FAKE', 'TESTKEY'],
  ],
  [
    JSON.stringify({ h: 'Authorization: Token token="TESTKEY_FAKE"', x: 1 }),
    '{"h":"Authorization: Token [redacted]","x":1}',
    ['TESTKEY_FAKE'],
  ],
] as const;

test('raw Authorization uses the key shape and explicit schemes mask quoted values', () => {
  for (const [input, expected] of rawAuthorization) {
    expect(looksLikeSecret(input)).toBe(true);
    expect(redactedJson(input)).toBe(JSON.stringify(expected));
  }
});

test('quoted X-API-Key masks the entire escaped value while preserving the logged JSON', () => {
  const copied = JSON.stringify({ h: quotedKeyHeader, x: 1 });
  expect(looksLikeSecret(copied)).toBe(true);
  expect(redactedJson(copied)).toBe(
    JSON.stringify(JSON.stringify({ h: 'X-API-Key: "[redacted]"', x: 1 })),
  );
  expect(redactedJson(quotedKeyHeader)).toBe(JSON.stringify('X-API-Key: "[redacted]"'));
});

test('quoted scheme and parameter values include escaped quotes and punctuation', () => {
  for (const [scheme, value] of [
    ['Basic', '"' + quotedKey + '"'],
    ['Token', 'token="' + quotedKey + '", nonce="FAKE_NONCE"'],
  ] as const) {
    const input = 'Authorization: ' + scheme + ' ' + value;
    expect(looksLikeSecret(input)).toBe(true);
    expect(redactedJson(input)).toBe(JSON.stringify('Authorization: ' + scheme + ' [redacted]'));
  }
});

test('Digest and Token parameters allow folds around equals and between parameters', () => {
  for (const [input, scheme] of [
    [foldedDigest, 'Digest'],
    [foldedToken, 'Token'],
  ] as const) {
    const next = '\r\n  X-API-Key: TESTKEY_NEXT';
    expect(looksLikeSecret(input)).toBe(true);
    expect(redactedJson(input + next)).toBe(
      JSON.stringify('Authorization: ' + scheme + ' [redacted]\r\n  X-API-Key: [redacted]'),
    );
  }
});

test('escaped header labels and values are masked in nested JSON strings', () => {
  for (const fixture of nestedHeaderFixtures) {
    const logInput = 'logInput' in fixture ? fixture.logInput : fixture.input;
    expect(looksLikeSecret(fixture.input)).toBe(true);
    expect(redactedJson(logInput)).toBe(JSON.stringify(fixture.expected));
  }
});

test('quoted header labels and unclosed value quotes are accepted as prose', () => {
  for (const input of quotedLabelProse) {
    expect(looksLikeSecret(input)).toBe(false);
    expect(redactedJson(input)).toBe(JSON.stringify(input));
  }
});

test('unfinished credential quotes use the plain token rules', () => {
  for (const [input, expected] of quoteFallbackFixtures) {
    expect(looksLikeSecret(input), input).toBe(true);
    expect(redactedJson(input), input).toBe(JSON.stringify(expected));
  }
});

test('backticks and curly quotes delimit real credential values', () => {
  for (const [input, expected] of delimitedValueFixtures) {
    expect(looksLikeSecret(input), input).toBe(true);
    expect(redactedJson(input), input).toBe(JSON.stringify(expected));
  }
});

test('header dressing and placeholders do not change the first-token credential rule', () => {
  for (const [input, expected] of dressedHeaderSecrets) {
    expect(looksLikeSecret(input), input).toBe(true);
    expect(redactedJson(input), input).toBe(JSON.stringify(expected));
  }
  for (const input of dressedHeaderProse) {
    expect(looksLikeSecret(input), input).toBe(false);
    expect(redactedJson(input), input).toBe(JSON.stringify(input));
  }
});

test('Authorization schemes mask valid Basic values and credential-shaped tokens', () => {
  for (const [input, expected] of schemeCredentialFixtures) {
    expect(looksLikeSecret(input), input).toBe(true);
    expect(redactedJson(input), input).toBe(JSON.stringify(expected));
  }
  for (const input of schemeProse) {
    expect(looksLikeSecret(input), input).toBe(false);
    expect(redactedJson(input), input).toBe(JSON.stringify(input));
  }
});

test('raw Authorization is masked before inspecting any following diagnostic or credential', () => {
  for (const [input, expected] of rawDiagnosticFixtures) {
    expect(looksLikeSecret(input), input).toBe(true);
    expect(redactedJson(input), input).toBe(JSON.stringify(expected));
    expect(redactSecrets(expected), input).toBe(expected);
  }
  expect(redactedJson({ msg: rawDiagnostic })).toBe(JSON.stringify({ msg: redactedDiagnostic }));
});

test('a quoted Digest realm can continue through a header-shaped indented line', () => {
  expect(looksLikeSecret(foldedRealm)).toBe(true);
  expect(redactedJson(foldedRealm)).toBe(JSON.stringify(foldedRealmRedacted));
});

test('redaction of repeated headers on one line scales with input size', () => {
  const field = 'Authorization: Basic FAKE ';
  const short = field.repeat(2_000);
  const long = short.repeat(4);
  expect(redactSecrets(long)).toBe('Authorization: Basic [redacted] '.repeat(8_000));

  const sample = (input: string) => {
    const start = Bun.nanoseconds();
    redactSecrets(input);
    return Bun.nanoseconds() - start;
  };
  // Warm both sizes, then compare their best samples to avoid GC and scheduling pauses.
  for (let i = 0; i < 3; i++) {
    sample(short);
    sample(long);
  }
  let shortTime = Infinity;
  let longTime = Infinity;
  for (let i = 0; i < 5; i++) {
    shortTime = Math.min(shortTime, sample(short));
    longTime = Math.min(longTime, sample(long));
  }
  expect(longTime / shortTime).toBeLessThan(10);
});

test('the release, commit and runtime scanners retain the expected shared rules', () => {
  const release = readFileSync(new URL('../scripts/release-check.ts', import.meta.url), 'utf8');
  const guard = readFileSync(new URL('../scripts/commit-guard.ts', import.meta.url), 'utf8');
  const runtime = readFileSync(
    new URL('../src/runtime/secret-patterns.ts', import.meta.url),
    'utf8',
  );
  const shapes = (source: string) =>
    Array.from(source.matchAll(/\bre:\s*(\/.+\/[a-z]*)/g), (m) => m[1]).sort();
  expect(guard).toContain("from './release-check.ts'");
  expect(guard).toMatch(/\bscanSecrets\(/);
  expect(shapes(release)).toEqual(sharedShapes.map(String).sort());
  expect(shapes(runtime)).toEqual([...sharedShapes, ...runtimeOnlyShapes].map(String).sort());
});

const shapeSamples = [
  fakeOpenRouter,
  'tf-TESTKEY-77776666555544443333',
  'sk-ant-' + 'FAKE'.repeat(8),
  'sk-proj-' + 'FAKE'.repeat(8),
  'ghp_' + 'FAKE'.repeat(9),
  'AKIA' + 'FAKE'.repeat(4),
  'AIza' + 'FAKE123'.repeat(5),
  'xoxb-TESTKEY-12345',
  ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' '),
  ['-----BEGIN', 'PGP PRIVATE KEY BLOCK-----'].join(' '),
  'FA0E'.repeat(16),
  'TESTKEY1234'.repeat(3) + 'TESTKEY123',
] as const;
const assignedSamples = [
  ['password = "', 'TESTKEY1'.repeat(5), '"'],
  ['Authorization: Basic ', 'TESTKEY1234FAKE5678==', ''],
  ['Bearer ', 'TESTKEY-1234-FAKE', ''],
  ['X-API-Key: ', 'TESTKEY1234', ''],
] as const;

test('runtime refuses and redacts recognized secrets, including made-up keys', () => {
  for (const sample of [
    ...shapeSamples,
    ...assignedSamples.map(([prefix, value, suffix]) => prefix + value + suffix),
  ]) {
    const text = 'Check this: ' + sample;
    expect(looksLikeSecret(text)).toBe(true);
    const log = redactedJson({ msg: text });
    expect(log).toContain('[redacted]');
    expect(log).not.toContain(sample);
  }
  expect(scanSecrets('fixture.txt', fakeOpenRouter)).toEqual([]);
  expect(redactedJson({ aboutYou: 'Private text', howToWork: 'More private text' })).toBe(
    '{"aboutYou":"[redacted]","howToWork":"[redacted]"}',
  );
});

test('runtime accepts ordinary sentences and examples without credential values', () => {
  expect(looksLikeSecret('Has two children, aged 8 and 11.')).toBe(false);
  expect(looksLikeSecret('Budget is 2,000 rupees a month.')).toBe(false);
  expect(looksLikeSecret('Use ?launch= for the launch parameter.')).toBe(false);
  expect(looksLikeSecret('Authorization:')).toBe(false);
  expect(looksLikeSecret('Authorization: Please ask me before making purchases.')).toBe(false);
  expect(looksLikeSecret('I am the bearer of good news.')).toBe(false);
});

const shortSchemes = [
  ['Authorization: Basic ', basic],
  ['authorization: bEaReR ', 'FAKE123'],
  ['Authorization: Token ', 'FAKE'],
  ['Authorization: aPiKeY ', 'FAKE'],
  ['Authorization: Digest ', 'FAKE'],
] as const;

test('explicit Authorization schemes detect and redact even short credentials', () => {
  for (const [prefix, credential] of shortSchemes) {
    expect(looksLikeSecret(prefix + credential)).toBe(true);
    expect(redactedJson(prefix + credential)).toBe(JSON.stringify(prefix + '[redacted]'));
    expect(looksLikeSecret(prefix.trimEnd())).toBe(false);
  }
});

const endings = ['\r\n', '\n'];
const emptyHeaders = ['Authorization:', 'Authorization: Bearer', 'Bearer'];
const adjacentHeaders = endings.flatMap((ending) => [
  ...emptyHeaders.map((header) => {
    const start = header + ending + 'X-API-Key: ';
    return [
      start + 'FAKE_OPENROUTER_HEADER_12345',
      start + '[redacted]',
      ['FAKE_OPENROUTER_HEADER_12345'],
    ] as const;
  }),
  [
    'Authorization: Bearer TESTKEY1234FAKE5678' + ending + 'X-API-Key: TESTKEY',
    'Authorization: Bearer [redacted]' + ending + 'X-API-Key: [redacted]',
    ['TESTKEY1234FAKE5678', 'TESTKEY'],
  ] as const,
]);

test('an empty Authorization header cannot swallow the name of an adjacent API key header', () => {
  for (const [input, output] of adjacentHeaders)
    expect(redactedJson(input)).toBe(JSON.stringify(output));
  for (const ending of endings)
    for (const header of emptyHeaders)
      expect(looksLikeSecret(header + ending + 'X-API-Key: ')).toBe(false);
});

const foldedHeaders = [
  ['Bearer\r\n ', 'TESTKEY_FOLDED', ['TESTKEY_FOLDED']],
  ['X-API-Key:\r\n\t', 'TESTKEY_FOLDED', ['TESTKEY_FOLDED']],
  ['Authorization: Basic\r\n ', 'FAKE', ['FAKE']],
  ['Authorization: Bearer ', 'FAKE123 \r\n\tTESTKEY_CONTINUED', ['FAKE123', 'TESTKEY_CONTINUED']],
  [
    'Authorization: Digest ',
    'username="FAKE_USERNAME",\r\n response="FAKE_RESPONSE"',
    ['FAKE_USERNAME', 'FAKE_RESPONSE'],
  ],
] as const;
const nextHeader = '\r\nNext-Header: visible';
test('log redaction masks folded header values and preserves the next independent line', () => {
  for (const [prefix, credential] of foldedHeaders) {
    expect(redactedJson(prefix + credential + nextHeader)).toBe(
      JSON.stringify(prefix + '[redacted]' + nextHeader),
    );
  }
});

const digestParameters = [
  [
    'username="FAKE_USERNAME", realm="FAKE_REALM", response="FAKE_RESPONSE"',
    ['FAKE_USERNAME', 'FAKE_REALM', 'FAKE_RESPONSE'],
  ],
  ["username*=UTF-8''FAKE_USERNAME, response=FAKE_RESPONSE", ['FAKE_USERNAME', 'FAKE_RESPONSE']],
] as const;
test('Digest Authorization is detected and all its parameter values are redacted', () => {
  for (const [parameters] of digestParameters) {
    const digest = 'Authorization: Digest ' + parameters;
    expect(looksLikeSecret(digest)).toBe(true);
    expect(redactedJson(digest + '\nNext line')).toBe(
      JSON.stringify('Authorization: Digest [redacted]\nNext line'),
    );
  }
});

const legacyForms = [
  ['?launch=', 'FAKE_LAUNCH'],
  ['&launch=', 'TESTKEY_LAUNCH'],
  ['alexagent_session=', 'FAKE_SESSION'],
  ['alexagent_session_45391=', 'TESTKEY_SESSION'],
  ['Authorization: Bearer ', 'FAKE1234'],
  ['X-API-Key: ', 'TESTKEY1234'],
  ['', 'sk-svcacct-FAKE_0123456789abcdefgh'],
  ['', 'sk-FAKE_0123456789abcdefgh'],
  ['', 'FA0E'.repeat(16)],
  ['', 'TESTKEY1234'.repeat(3) + 'TESTKEY123'],
] as const;
test('log redaction still masks the legacy forms, including short copied headers', () => {
  for (const [marker, sample] of legacyForms)
    expect(redactedJson(marker + sample)).toBe(JSON.stringify(marker + '[redacted]'));
});

test('never worse: historical credentials are masked and quoted label prose stays intact', () => {
  const launch = 'a'.repeat(43);
  const session = 'b'.repeat(43);
  const hash = 'c'.repeat(64);
  const cookie = 'alexagent_session_4317=' + session;
  const msg = 'request /?launch=' + launch + ' cookie ' + cookie + '; hash ' + hash;
  const authorization = 'Bearer sensitive';
  const openRouter = 'sk-or-v1-TESTKEY-aaaa1111bbbb2222cccc3333dddd';
  const oldKeyLines = [
    'sk-or-v1-' + '0000-made-up-but-long',
    'sk-ant-api03-' + 'abcdefghijklmnopqrstuvwxyz',
    'sk-proj-' + 'abcdefghijklmnopqrstuvwxyz012345',
    'sk-' + 'abcdefghijklmnopqrstuvwxyz',
    'Authorization: Bearer abc.def-123',
    'X-API-Key: tfabcdef12345',
  ];
  const oldKeys = oldKeyLines.join(' | ');

  // For legacy structured fields, use a labelled text equivalent for the
  // refusal check and the original object shape for the logger.
  const fixtures: (readonly [input: string, credentials: readonly string[], logInput?: unknown])[] =
    [
      [
        msg,
        [launch, session, hash, 'sensitive'],
        {
          msg,
          token: session,
          launch,
          token_hash: hash,
          req: { headers: { cookie, authorization } },
        },
      ],
      ['Authorization: Bearer FAKE_sensitive', ['FAKE_sensitive', 'sensitive'], { authorization }],
      ['alexagent_session_4317=FAKE_TOKEN; alexagent_session=FAKE_OLD', ['FAKE_TOKEN', 'FAKE_OLD']],
      [
        'Bearer ' + openRouter,
        [openRouter],
        { msg: 'request', body: { key: openRouter }, header: 'Bearer ' + openRouter },
      ],
      [
        'OpenRouter said: invalid ' + openRouter,
        [openRouter],
        { msg: 'error', error: 'OpenRouter said: invalid ' + openRouter },
      ],
      [
        oldKeys,
        ['made-up-but-long', 'abcdefghijklmnop', 'abc.def-123', 'tfabcdef12345', 'anything'],
        { msg: oldKeys, key: 'anything' },
      ],
      ['X-API-Key: FAKE_anything', ['FAKE_anything', 'anything'], { key: 'anything' }],
      ...oldKeyLines.map((line) => [line, [line.slice(line.lastIndexOf(' ') + 1)]] as const),
      ...exampleHeaders.flatMap(([, input, secret, , credentials]) =>
        secret ? [[input, credentials] as const] : [],
      ),
      ...rawAuthorization.map(([input, , credentials]) => [input, credentials] as const),
      ...shapeSamples.map((sample) => ['Check this: ' + sample, [sample]] as const),
      ...assignedSamples.map(
        ([prefix, value, suffix]) => ['Check this: ' + prefix + value + suffix, [value]] as const,
      ),
      ...shortSchemes.map(([prefix, value]) => [prefix + value, [value]] as const),
      ...adjacentHeaders.map(([input, , credentials]) => [input, credentials] as const),
      ...foldedHeaders.map(
        ([prefix, value, credentials]) => [prefix + value + nextHeader, credentials] as const,
      ),
      ...digestParameters.map(
        ([parameters, credentials]) =>
          ['Authorization: Digest ' + parameters + '\nNext line', credentials] as const,
      ),
      ...legacyForms.map(([prefix, value]) => [prefix + value, [value]] as const),
      [overlap, [fakeOpenRouter]],
      [quotedKeyHeader, ['FAKE_BEGIN', 'TESTKEY_END']],
      [JSON.stringify({ h: quotedKeyHeader, x: 1 }), ['FAKE_BEGIN', 'TESTKEY_END']],
      ['Authorization: Basic "' + quotedKey + '"', ['FAKE_BEGIN', 'TESTKEY_END']],
      [
        'Authorization: Token token="' + quotedKey + '", nonce="FAKE_NONCE"',
        ['FAKE_BEGIN', 'TESTKEY_END', 'FAKE_NONCE'],
      ],
      [foldedDigest, ['FAKE_USERNAME', 'FAKE_RESPONSE']],
      [foldedToken, ['TESTKEY_TOKEN', 'FAKE_NONCE', 'TESTKEY_SUFFIX']],
      [foldedRealm, ['Internal services', 'Region: East', 'FAKE_REGION_RESPONSE', 'TESTKEY_NEXT']],
      ...nestedHeaderFixtures.map(
        (fixture) =>
          [
            fixture.input,
            fixture.credentials,
            'logInput' in fixture ? fixture.logInput : fixture.input,
          ] as const,
      ),
      ...quoteFallbackFixtures.map(([input, , credentials]) => [input, credentials] as const),
      ...delimitedValueFixtures.map(([input, , credentials]) => [input, credentials] as const),
      ...dressedHeaderSecrets.map(([input, , credentials]) => [input, credentials] as const),
      ...schemeCredentialFixtures.map(([input, , credentials]) => [input, credentials] as const),
      ...rawDiagnosticFixtures.map(([input, , credentials]) => [input, credentials] as const),
      [rawDiagnostic, [rawDiagnosticKey], { msg: rawDiagnostic }],
    ];

  for (const [input, credentials, logInput = input] of fixtures) {
    expect(looksLikeSecret(input), input).toBe(true);
    const logged = redactedJson(logInput);
    expect(logged, input).toContain('[redacted]');
    for (const credential of credentials) {
      expect(logged, input).not.toContain(JSON.stringify(credential).slice(1, -1));
    }
  }
  for (const input of [...quotedLabelProse, ...dressedHeaderProse, ...schemeProse]) {
    expect(looksLikeSecret(input), input).toBe(false);
    expect(redactedJson(input), input).toBe(JSON.stringify(input));
  }
});
