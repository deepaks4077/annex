import { expect, test } from 'bun:test';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { DEFAULT_MEMORY_LIMITS, type AppSettings } from '@alexagent/protocol';
import {
  AccountMenu,
  AccountMenuContent,
  type AccountMenuProps,
} from '../src/candidates/studio/AccountMenu.tsx';
import { KeyDialog } from '../src/candidates/studio/KeyDialog.tsx';
import {
  SettingsScreen,
  type SettingsScreenProps,
} from '../src/candidates/studio/SettingsScreen.tsx';
import { PrivacyScreen } from '../src/candidates/studio/PrivacyScreen.tsx';
import {
  accountInitials,
  connectionText,
  keyError,
  maskedKey,
  menuFocusIndex,
  serviceName,
} from '../src/candidates/studio/account-types.ts';

const noop = () => {};
const settings: AppSettings = {
  yourName: 'Ada',
  aboutYou: null,
  howToWork: null,
  memory: { enabled: true, askFirst: true },
  memoryLimits: { ...DEFAULT_MEMORY_LIMITS },
  memoryLimitsSetByEnvironment: [],
  webSearchReady: true,
  setByEnvironment: [],
  version: '0.1.0',
  models: ['example/first', 'example/second'],
  defaultModel: 'example/second',
  webSearch: true,
  agentName: 'Alex',
  budget: { conversationCapUsd: 2, dailyCapUsd: 10, todayUsd: 1.25 },
};
const menuProps: AccountMenuProps = {
  name: 'Ada Lovelace',
  openrouter: { status: 'connected', last4: '1234' },
  tinyfish: { status: 'connected', last4: '5678' },
  settings,
  modelName: 'Second model',
  version: '0.1.0',
  theme: 'system',
  onTheme: noop,
  onKey: noop,
  onSettings: noop,
  onPrivacy: noop,
};
const screenProps: SettingsScreenProps = {
  section: 'ai',
  settings,
  userName: 'Ada',
  models: [
    { id: 'example/first', label: 'First model', tested: true, priceHint: '$1 / million' },
    { id: 'example/second', label: 'Second model', tested: false, priceHint: '$2 / million' },
  ],
  openrouter: menuProps.openrouter,
  tinyfish: menuProps.tinyfish,
  version: '0.1.0',
  locks: {},
  computer: { state: 'Ready' },
  theme: 'system',
  onTheme: noop,
  onSave: async () => {},
  onTest: async () => {},
  onRemove: async () => {},
  onKey: noop,
  onPrivacy: noop,
  onDone: noop,
};
const inputs = (html: string) => html.match(/<input\b[^>]*>/g) ?? [];
test('environment key dialogs are read-only even when reached from another control', () => {
  const html = render(
    <KeyDialog
      service="openrouter"
      card={{ status: 'key-refused', last4: '1234', setByEnvironment: true }}
      actions={{ test: () => Promise.resolve({ ok: true }), save: async () => {} }}
      onClose={noop}
      onSaved={noop}
    />,
  );
  expect(html).toContain('Set when Annex was started · read-only');
  expect(inputs(html)[0]).toContain('disabled');
  for (const label of ['Test', 'Save'])
    expect(html).toMatch(new RegExp(`<button[^>]*disabled[^>]*>${label}</button>`));
});
const field = (html: string, label: string) => {
  expect(html).toContain(label);
  const input = html.slice(html.indexOf(label)).match(/<input\b[^>]*>/)?.[0];
  expect(input).toBeDefined();
  return input ?? '';
};

test.each([
  ['connected', 'Connected', 'OpenRouter · connected'],
  ['not-connected', 'Not connected', 'AI service not connected'],
  ['key-refused', 'Key refused', 'OpenRouter key refused'],
  ['no-credit', 'No credit left', 'OpenRouter · no credit left'],
] as const)('%s has a plain status in row and menu', (status, label, summary) => {
  const props = { ...menuProps, openrouter: { status } };
  const row = render(<AccountMenu {...props} />);
  expect(row).toContain(summary);
  expect(connectionText({ status })).toBe(summary);
  expect(render(<AccountMenuContent {...props} />)).toContain(label);
  expect(row.includes('is-warning')).toBe(status !== 'connected');
});

test('account trigger has menu semantics and local identity, initially collapsed', () => {
  const html = render(<AccountMenu {...menuProps} />);
  expect(html).toContain('aria-haspopup="menu"');
  expect(html).toContain('aria-expanded="false"');
  expect(html).toMatch(/aria-controls="[^"]+"/);
  expect(html).toContain('Ada Lovelace');
  expect(html).toContain('>AL</span>');
  expect(html).not.toContain('role="menu"');
  expect(render(<AccountMenu {...menuProps} name="  " />)).toContain('<strong>You</strong>');
});

test('menu masks keys, exposes menuitem roles, spending and privacy without sign-out', () => {
  const html = render(
    <AccountMenuContent
      {...menuProps}
      openrouter={{ status: 'connected', last4: 'synthetic-secret-1234' }}
    />,
  );
  for (const text of [
    'Connected · key •••• 1234',
    'Change OpenRouter key…',
    'On · key •••• 5678',
    'Model<small',
    '>Second model</small>',
    'aria-label="Change TinyFish key…"',
    '$1.25 of $10.00',
    'Privacy',
    'Annex Preview 0.1.0',
  ])
    expect(html).toContain(text);
  expect(html).not.toContain('synthetic-secret');
  expect(html).not.toMatch(/sign[ -]?out|log[ -]?out/i);
  const buttons = html.match(/<button\b[^>]*>/g) ?? [];
  expect(buttons.length).toBeGreaterThan(3);
  for (const button of buttons) {
    expect(button).toMatch(/role="menuitem(?:radio)?"/);
    expect(button).toContain('tabindex="-1"');
  }
  expect(html).toMatch(/<meter[^>]*max="10"[^>]*value="1.25"/);
});

test('missing keys offer Add and explain unavailable search; disabled search stays off', () => {
  const html = render(
    <AccountMenuContent
      {...menuProps}
      settings={undefined}
      openrouter={{ status: 'not-connected' }}
      tinyfish={{ status: 'not-connected' }}
    />,
  );
  for (const text of [
    'Add OpenRouter key…',
    'Add TinyFish key…',
    'Off: no TinyFish key, so Alex can’t search the web',
    'Loading…',
  ])
    expect(html).toContain(text);
  expect(html).not.toContain('••••');
  expect(html).not.toContain('<meter');
  expect(
    render(<AccountMenuContent {...menuProps} settings={{ ...settings, webSearch: false }} />),
  ).toContain('Off · web search is turned off');
});

test.each(['system', 'light', 'dark'] as const)(
  '%s is the sole selected theme in menu and settings',
  (theme) => {
    const label = theme.charAt(0).toUpperCase() + theme.slice(1);
    const menu = render(<AccountMenuContent {...menuProps} theme={theme} />);
    const radios = menu.match(/<button[^>]*role="menuitemradio"[^>]*>[^<]*<\/button>/g) ?? [];
    expect(radios).toHaveLength(3);
    const selected = radios.filter((button) => button.includes('aria-checked="true"'));
    expect(selected).toHaveLength(1);
    expect(selected[0]).toContain(`>${label}</button>`);
    const html = render(<SettingsScreen {...screenProps} theme={theme} />);
    const options = html.match(/<input[^>]*name="appearance"[^>]*>[^<]*/g) ?? [];
    expect(options).toHaveLength(3);
    const checked = options.filter((option) => option.includes('checked=""'));
    expect(checked).toHaveLength(1);
    expect(checked[0]).toContain(`>${label}`);
  },
);

test.each(['openrouter', 'tinyfish'] as const)(
  '%s key dialog starts with empty password and disabled Test and Save',
  (service) => {
    const html = render(
      <KeyDialog
        service={service}
        card={{ status: 'connected', last4: 'synthetic-secret-1234' }}
        actions={{ test: () => Promise.resolve({ ok: true }), save: async () => {} }}
        onClose={noop}
        onSaved={noop}
      />,
    );
    expect(html).toContain(`Change ${serviceName(service)} key`);
    expect(html).toContain('Current key •••• 1234');
    expect(html).not.toContain('synthetic-secret');
    const fields = inputs(html);
    expect(fields).toHaveLength(1);
    expect(fields[0]).toContain('type="password"');
    expect(fields[0]).toContain('autoComplete="off"');
    expect(fields[0]).toContain('spellCheck="false"');
    expect(fields[0]).not.toMatch(/\bvalue=/);
    for (const label of ['Save', 'Test'])
      expect(html).toMatch(new RegExp(`<button[^>]*disabled=""[^>]*>${label}</button>`));
    const inputId = /id="([^"]+)"/.exec(fields[0] ?? '')?.[1];
    expect(inputId).toBeTruthy();
    expect(html).toContain(`for="${inputId}"`);
    for (const attribute of ['aria-labelledby', 'aria-describedby']) {
      const id = new RegExp(`${attribute}="([^"]+)"`).exec(html)?.[1];
      expect(id).toBeTruthy();
      expect(html).toContain(`id="${id}"`);
    }
    expect(html).toContain(
      'Your key is kept in your Mac’s Keychain. It’s never shown again in full.',
    );
  },
);

test('missing key dialog has Add title without a current key', () => {
  const html = render(
    <KeyDialog
      service="openrouter"
      card={{ status: 'not-connected' }}
      actions={{
        test: () => Promise.resolve({ ok: false, code: 'invalid_key' }),
        save: async () => {},
      }}
      onClose={noop}
      onSaved={noop}
    />,
  );
  expect(html).toContain('Add OpenRouter key');
  expect(html).not.toContain('Current key');
});

test('settings shows the selected default model, spending and local optional name', () => {
  const html = render(<SettingsScreen {...screenProps} />);
  const models = inputs(html).filter((input) => input.includes('name="default-model"'));
  expect(models).toHaveLength(2);
  expect(models[0]).not.toContain('checked=""');
  expect(models[1]).toContain('checked=""');
  expect(models[1]).toContain('value="example/second"');
  for (const text of [
    'Tested with Alex',
    'Not yet tested with Alex',
    '$1.25 of $10.00',
    'Key •••• 1234',
    'Key •••• 5678',
    'private hosts only',
    'Your name is shown only in Annex on this Mac. It isn’t sent to the AI.',
  ])
    expect(html).toContain(text);
  expect(field(html, 'Per conversation ($)')).toContain('value="2"');
  expect(field(html, 'Per day ($)')).toContain('value="10"');
  expect(field(html, 'Assistant’s name')).toContain('value="Alex"');
  expect(field(html, 'Your name (optional)')).toContain('value="Ada"');
  expect(field(html, 'Your name (optional)')).not.toContain('required');
  expect(html).not.toMatch(/sign[ -]?out|log[ -]?out/i);
});

test('environment locks disable model, web, assistant and budget but not local name', () => {
  const html = render(
    <SettingsScreen
      {...screenProps}
      locks={{
        agentName: true,
        defaultModel: true,
        webSearch: true,
        conversationCapUsd: true,
        dailyCapUsd: true,
      }}
    />,
  );
  for (const label of ['Assistant’s name', 'Per conversation ($)', 'Per day ($)'])
    expect(field(html, label)).toContain('disabled=""');
  expect(field(html, 'Your name (optional)')).not.toContain('disabled');
  const locked = inputs(html).filter((input) => /name="default-model"|type="checkbox"/.test(input));
  expect(locked).toHaveLength(3);
  for (const input of locked) expect(input).toContain('disabled=""');
  expect(html.match(/Set when Annex was started · read-only/g)).toHaveLength(5);
});

test('settings without services disables search and explains model setup', () => {
  const html = render(
    <SettingsScreen
      {...screenProps}
      settings={undefined}
      models={[]}
      tinyfish={{ status: 'not-connected' }}
      openrouter={{ status: 'not-connected' }}
    />,
  );
  expect(html).toContain('Connect OpenRouter to choose a model.');
  expect(html).toContain('Off: no TinyFish key, so Alex can’t search the web.');
  expect(inputs(html).find((input) => input.includes('type="checkbox"'))).toContain('disabled=""');
  expect(html).not.toContain('Test again');
  expect(html).not.toContain('Replace key');
});

test('privacy explains local data, private hosts, conditional search and no telemetry', () => {
  const html = render(<PrivacyScreen onDone={noop} />);
  for (const text of [
    'Your work stays yours',
    'Your conversations and settings',
    'Your keys, in the Mac’s Keychain',
    'Your name, if you set one',
    'Sent only to services you set up',
    'private host is available, the answer fails instead of going elsewhere',
    'Without a key, nothing is sent.',
    'cannot open web pages or download files.',
    'collects no usage data or crash reports.',
    'Show your keys in full again or write them to logs.',
    'Change the original files in folders you share.',
    '← Back to Annex',
  ])
    expect(html).toContain(text);
  expect(html).not.toMatch(/sign[ -]?out|log[ -]?out/i);
});

test('Privacy includes the approved wording for memory and custom instructions', () => {
  const html = render(<PrivacyScreen onDone={noop} />).replaceAll('&#x27;', "'");
  expect(html).toContain(
    "Your custom instructions and your memories (the ones you approve, add yourself, or let Alex save on its own) are stored on this Mac and sent to the AI service with your messages. Alex's web searches use words Alex writes; it's told to keep private details out of them. Forgetting a memory erases it from your memory list and from new conversations. A conversation keeps what you and Alex said in it, including memories Alex suggested or mentioned there, until you delete it. Your Mac's own backups, such as Time Machine, may keep older copies.",
  );
});

test('mask and initials helpers handle missing keys, long secrets, whitespace and Unicode', () => {
  expect(maskedKey()).toBe('');
  expect(maskedKey('')).toBe('');
  expect(maskedKey('synthetic-secret-1234')).toBe('•••• 1234');
  expect(accountInitials('  ada   lovelace byron ')).toBe('AL');
  expect(accountInitials('  ')).toBe('');
  expect(accountInitials('éloïse 🦊')).toBe('É🦊');
});

test('menu focus wraps and leaves dismissal keys to the caller', () => {
  expect(menuFocusIndex('ArrowDown', 2, 3)).toBe(0);
  expect(menuFocusIndex('ArrowUp', 0, 3)).toBe(2);
  expect(menuFocusIndex('ArrowDown', -1, 3)).toBe(0);
  expect(menuFocusIndex('Home', 2, 3)).toBe(0);
  expect(menuFocusIndex('End', 0, 3)).toBe(2);
  expect(menuFocusIndex('ArrowDown', 0, 1)).toBe(0);
  expect(menuFocusIndex('ArrowDown', 0, 0)).toBeUndefined();
  for (const key of ['Tab', 'Escape', 'Enter', 'x'])
    expect(menuFocusIndex(key, 0, 3)).toBeUndefined();
});

const errors = [
  [
    ['invalid_key', 'key_refused', 'unauthorized', 'forbidden', '401', '403'],
    "That key wasn't accepted. Check you copied all of it, or create a new one.",
  ],
  [
    ['no_credit', 'insufficient_credit', 'insufficient_quota', '402'],
    'Your account has no credit left. Add credit on SERVICE, then press Test again.',
  ],
  [['rate_limited', '429'], 'SERVICE asked us to slow down. Wait a minute and press Test again.'],
  [
    ['service_unavailable', 'provider_error', 'server_error'],
    'SERVICE is having problems right now. Try again in a few minutes.',
  ],
  [
    ['no_private_host', 'no_endpoints'],
    'No private host offers this model right now. Pick another model, or try later.',
  ],
] as const;
test.each(['openrouter', 'tinyfish'] as const)(
  '%s errors are plain, actionable and never echo arbitrary provider content',
  (service) => {
    for (const [codes, message] of errors)
      for (const code of codes) {
        expect(keyError(code, service)).toBe(message.replace('SERVICE', serviceName(service)));
        expect(keyError(code.toUpperCase(), service)).toBe(keyError(code, service));
      }
    for (const code of [
      '',
      'network',
      '500',
      'Error: Bearer synthetic-secret-1234',
      '<script>alert(1)</script>',
      '{"error":"private request body"}',
    ]) {
      expect(keyError(code, service)).toBe(
        `Couldn't reach ${serviceName(service)}. Check your internet connection and try again.`,
      );
    }
  },
);
