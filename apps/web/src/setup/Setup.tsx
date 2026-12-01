/**
 * First-run setup screens, in the Paper
 * look. All the rules live in controller.ts and flow.ts; these components only render a SetupView.
 */
import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from 'react';
import type { KeyService, ModelInfo, SetupStepNumber } from './contract.ts';
import type { SetupClient } from './client.ts';
import { SetupController, type KeyState, type SetupMode, type SetupView } from './controller.ts';
import {
  budgetHint,
  failureReport,
  maskedKey,
  priceHint,
  progressLabel,
  shortDescription,
  shortDollars,
  STARTER_IDEAS,
  COUNTED_STEPS,
} from './flow.ts';
import { usePaperTheme } from '../candidates/studio/paper-theme.ts';
import './setup.css';

type SetupProps = {
  client: SetupClient;
  mode: SetupMode;
  startAt?: SetupStepNumber;
  onFinish: (starter?: string) => void;
};

export function Setup({ client, mode, startAt, onFinish }: SetupProps) {
  const [ctl] = useState(() => new SetupController(client, onFinish, mode));
  useEffect(() => {
    void ctl.load(startAt);
    return () => ctl.dispose();
  }, [ctl, startAt]);
  const view = useSyncExternalStore(ctl.subscribe, ctl.get);
  const { theme } = usePaperTheme();
  return (
    <div className="ui-studio ui-setup" data-theme={theme}>
      <SetupScreen view={view} ctl={ctl} />
    </div>
  );
}

/** One render of the flow. Exported for tests (static rendering of each step). */
export function SetupScreen({ view, ctl }: { view: SetupView; ctl: SetupController }) {
  const label = view.phase === 'steps' ? progressLabel(view.step) : undefined;
  return (
    <>
      <header className="su-top">
        <span className="su-mark" aria-hidden>
          A
        </span>
        <b>Annex</b>
        <div className="su-progress" style={label ? undefined : { visibility: 'hidden' }}>
          <div
            className="su-bar"
            role="progressbar"
            aria-label="Setup progress"
            aria-valuemin={1}
            aria-valuemax={COUNTED_STEPS}
            aria-valuenow={view.step}
            aria-valuetext={label}
          >
            <i
              style={{ width: `${(Math.min(view.step, COUNTED_STEPS) / COUNTED_STEPS) * 100}%` }}
            />
          </div>
          <span>{label}</span>
        </div>
      </header>
      <main className="su-main">
        {view.phase === 'loading' && <p className="su-muted">Loading…</p>}
        {view.phase === 'error' && (
          <section className="su-step">
            <h1>Setup couldn't start</h1>
            <p className="su-lead">{view.error}</p>
          </section>
        )}
        {view.phase === 'check' && <CheckScreen view={view} ctl={ctl} />}
        {(view.phase === 'steps' || view.phase === 'finished') && (
          <StepScreen view={view} ctl={ctl} />
        )}
      </main>
    </>
  );
}

function useHeadingFocus(key: unknown) {
  const ref = useRef<HTMLHeadingElement>(null);
  const first = useRef(true);
  useEffect(() => {
    // Move focus to each new step's heading (FS11), but not on the first screen.
    if (first.current) {
      first.current = false;
      return;
    }
    ref.current?.focus();
    window.scrollTo(0, 0);
  }, [key]);
  return ref;
}

function Step({
  title,
  lead,
  children,
  nav,
  error,
  headingKey,
}: {
  title: ReactNode;
  lead?: ReactNode;
  children?: ReactNode;
  nav: ReactNode;
  error?: string | undefined;
  headingKey: unknown;
}) {
  const heading = useHeadingFocus(headingKey);
  return (
    <section className="su-step" aria-labelledby="su-title">
      <h1 id="su-title" ref={heading} tabIndex={-1}>
        {title}
      </h1>
      {lead && <p className="su-lead">{lead}</p>}
      {children}
      {error && (
        <div className="su-note err" role="alert">
          {error}
        </div>
      )}
      <div className="su-nav">{nav}</div>
    </section>
  );
}

function Back({ ctl }: { ctl: SetupController }) {
  return (
    <button type="button" className="su-btn quiet" onClick={ctl.back}>
      Back
    </button>
  );
}

function copy(text: string) {
  // Writing only: setup never reads the clipboard.
  navigator.clipboard.writeText(text).catch(() => undefined);
}

// ---------- step 0 ----------

function CheckScreen({ view, ctl }: { view: SetupView; ctl: SetupController }) {
  const check = view.check;
  if (!check) return null;
  const failed = check.items.find((item) => !item.ok);
  return (
    <Step
      headingKey="check"
      title={check.title}
      lead={check.message}
      nav={
        <>
          <button
            type="button"
            className="su-btn quiet"
            onClick={() =>
              copy(
                failureReport({
                  step: '0 Checking this Mac',
                  code: failed?.label ?? 'unknown',
                  version: view.version,
                  macos: view.status?.platform.macos,
                }),
              )
            }
          >
            Copy details
          </button>
          <span className="su-sp" />
          {check.canRetry && (
            <button type="button" className="su-btn primary" onClick={() => void ctl.recheck()}>
              Check again
            </button>
          )}
        </>
      }
    >
      <ul className="su-card su-check" aria-label="What Annex checked">
        {check.items.map((item) => (
          <li key={item.label}>
            <span className={item.ok ? 'v' : 'x'} aria-hidden>
              {item.ok ? '✓' : '✕'}
            </span>
            <span className="visually-hidden">{item.ok ? 'Passed: ' : 'Failed: '}</span>
            {item.label}
            {item.detail && <span className="su-faint"> · {item.detail}</span>}
          </li>
        ))}
      </ul>
    </Step>
  );
}

// ---------- steps 1–8 ----------

function StepScreen({ view, ctl }: { view: SetupView; ctl: SetupController }) {
  switch (view.step) {
    case 1:
      return <Welcome view={view} ctl={ctl} />;
    case 2:
      return <CanAndCant view={view} ctl={ctl} />;
    case 3:
      return <PrepareComputer view={view} ctl={ctl} />;
    case 4:
      return <ConnectOpenRouter view={view} ctl={ctl} />;
    case 5:
      return <WebSearch view={view} ctl={ctl} />;
    case 6:
      return <SpendingLimits view={view} ctl={ctl} />;
    case 7:
      return <Names view={view} ctl={ctl} />;
    case 8:
      return <Ready view={view} ctl={ctl} />;
  }
}

type StepProps = { view: SetupView; ctl: SetupController };

function Welcome({ view, ctl }: StepProps) {
  return (
    <Step
      headingKey={1}
      title="Meet Alex"
      lead="An assistant that works on your Mac, in its own safe computer. It can read documents, sort files, work with spreadsheets and search the web, and it asks before doing anything that matters."
      error={view.error}
      nav={
        <>
          <span className="su-sp" />
          <button
            type="button"
            className="su-btn primary"
            disabled={view.busy}
            onClick={() => void ctl.next()}
          >
            Get started
          </button>
        </>
      }
    >
      <div className="su-card su-points">
        <p>
          <span aria-hidden>🔒</span>
          <span>
            <b>Private by design.</b> Your files stay on your Mac. Alex works on copies, and nothing
            changes until you say so.
          </span>
        </p>
        <p>
          <span aria-hidden>🧭</span>
          <span>
            <b>You stay in charge.</b> You choose the AI model, set spending limits, and approve
            what matters.
          </span>
        </p>
        <p>
          <span aria-hidden>⏱</span>
          <span>
            <b>About 3 minutes</b> to set up. You can change everything later in Settings.
          </span>
        </p>
      </div>
    </Step>
  );
}

function CanAndCant({ view, ctl }: StepProps) {
  return (
    <Step
      headingKey={2}
      title="What Alex can and can't do"
      lead="A quick, honest picture before you start."
      error={view.error}
      nav={
        <>
          <Back ctl={ctl} />
          <span className="su-sp" />
          <button
            type="button"
            className="su-btn primary"
            disabled={view.busy}
            onClick={() => void ctl.next()}
          >
            I understand
          </button>
        </>
      }
    >
      <div className="su-cols">
        <div className="su-card">
          <h2>Alex can</h2>
          <ul>
            <li>
              Work on <b>copies</b> of folders you choose
            </li>
            <li>
              Run programs in <b>its own computer</b>
            </li>
            <li>Search the web, if you turn it on</li>
            <li>
              Alex can suggest things to remember about you. You approve each one, and can turn this
              off in Settings.
            </li>
          </ul>
        </div>
        <div className="su-card">
          <h2>Alex can't</h2>
          <ul>
            <li>See the rest of your Mac's files</li>
            <li>Change the original files in folders you share</li>
            <li>Reach other devices on your home network</li>
            <li>Spend more than the limits you set</li>
          </ul>
        </div>
      </div>
      <div className="su-note warn su-good">
        Good to know: Alex can make mistakes, so check anything important. AI services charge per
        use; you'll set limits in a moment.
      </div>
    </Step>
  );
}

function PrepareComputer({ view, ctl }: StepProps) {
  const sandbox = view.sandbox;
  const ready = sandbox.status === 'ready';
  const running = sandbox.status === 'running';
  const failed = sandbox.status === 'failed';
  return (
    <Step
      headingKey={3}
      title="Prepare Alex's computer"
      lead="Alex works in a small, separate Linux computer inside your Mac. It can't see your files unless you give it a copy of a folder."
      error={view.error}
      nav={
        <>
          <Back ctl={ctl} />
          <span className="su-sp" />
          {failed && sandbox.failures >= 2 && (
            <button
              type="button"
              className="su-btn quiet"
              disabled={view.busy}
              onClick={() => void ctl.continueWithoutSandbox()}
            >
              Continue without Alex's computer
            </button>
          )}
          {ready && view.mode === 'again' && (
            <button type="button" className="su-btn quiet" onClick={() => void ctl.prepare()}>
              Prepare again
            </button>
          )}
          {ready ? (
            <button
              type="button"
              className="su-btn primary"
              disabled={view.busy}
              onClick={() => void ctl.next()}
            >
              Continue
            </button>
          ) : (
            <button
              type="button"
              className="su-btn primary"
              disabled={running}
              onClick={() => void ctl.prepare()}
            >
              {failed ? 'Try again' : running ? 'Preparing…' : 'Prepare'}
            </button>
          )}
        </>
      }
    >
      <div className="su-card">
        <dl className="su-disk">
          <dt>Disk space now</dt>
          <dd>about {sandbox.diskGb ?? 1} GB</dd>
          <dt>For each conversation's computer, while it's kept</dt>
          <dd>about 0.5 GB</dd>
          <dt>Download</dt>
          <dd>none now: the Linux system was downloaded during setup</dd>
        </dl>
        <div
          className="su-prep"
          role="progressbar"
          aria-label="Preparing Alex's computer"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(sandbox.percent)}
        >
          <i style={{ width: `${sandbox.percent}%` }} />
        </div>
        <div className="su-prep-msg" aria-live="polite">
          {ready && sandbox.fake ? (
            <span>
              Alex's computer isn't set up on this Mac, so there's nothing to prepare here. To set
              it up, quit Annex, run bun run setup in Terminal, then start it again.
            </span>
          ) : ready ? (
            <span className="su-ok-text">✓ Alex's computer is ready.</span>
          ) : running ? (
            sandbox.message
          ) : failed ? null : (
            'Takes about 10 seconds.'
          )}
        </div>
        {failed && sandbox.error && (
          <div className="su-note err" role="alert">
            Couldn't prepare Alex's computer: {sandbox.error.message}
            {sandbox.failures >= 2 && (
              <>
                {' '}
                You can go on without it: Alex can then only chat and search the web, and you can
                prepare it later in Settings.
              </>
            )}{' '}
            <button type="button" className="su-link" onClick={() => copy(ctl.sandboxReport())}>
              Copy details
            </button>
          </div>
        )}
      </div>
    </Step>
  );
}

/**
 * The key field: a password field the browser doesn't fill or remember. Its value never goes into
 * React state; it's read when you press Test or Continue, and emptied once the key is saved.
 */
function KeyField({
  service,
  label,
  placeholder,
  state,
  ctl,
  inputRef,
  help,
}: {
  service: KeyService;
  label: string;
  placeholder: string;
  state: KeyState;
  ctl: SetupController;
  inputRef: RefObject<HTMLInputElement | null>;
  help: ReactNode;
}) {
  const id = `su-key-${service}`;
  const saved = state.card.saved && !state.replacing;
  const fixed = state.card.fixed === true;
  const test = () => void ctl.testKey(service, saved ? '' : (inputRef.current?.value ?? ''));
  return (
    <div className="su-field">
      {saved ? (
        <>
          <span className="su-label">{label}</span>
          <div className="su-keyrow">
            <span className="su-saved">
              Saved in your Mac's Keychain · key {maskedKey(state.card.last4)}
            </span>
            <button
              type="button"
              className="su-btn"
              disabled={state.test === 'testing'}
              onClick={test}
            >
              {state.test === 'passed' ? 'Test again' : 'Test'}
            </button>
          </div>
          {fixed ? (
            <small>Set when Annex was started, so it can't be changed here.</small>
          ) : (
            <div className="su-row">
              <button type="button" className="su-link" onClick={() => ctl.replaceKey(service)}>
                Replace
              </button>
              <button type="button" className="su-link" onClick={() => void ctl.removeKey(service)}>
                Remove
              </button>
            </div>
          )}
        </>
      ) : (
        <>
          <label htmlFor={id}>{label}</label>
          <div className="su-keyrow">
            <input
              id={id}
              ref={inputRef}
              type="password"
              name={`${service}-key`}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              data-1p-ignore=""
              data-lpignore="true"
              placeholder={placeholder}
              onInput={() => ctl.keyEdited(service)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  test();
                }
              }}
            />
            <button
              type="button"
              className="su-btn"
              disabled={state.test === 'testing'}
              onClick={test}
            >
              Test
            </button>
          </div>
          <small>{help}</small>
          {state.card.saved && (
            <div className="su-row">
              <button type="button" className="su-link" onClick={() => ctl.cancelReplace(service)}>
                Keep the saved key {maskedKey(state.card.last4)}
              </button>
            </div>
          )}
        </>
      )}
      <div className="su-result" aria-live="polite">
        {state.test === 'testing' && (
          <div className="su-muted">
            Testing with {service === 'openrouter' ? 'OpenRouter' : 'TinyFish'}…
          </div>
        )}
        {state.message && state.test !== 'testing' && (
          <div
            className={`su-note ${state.message.tone}`}
            role={state.message.tone === 'ok' ? undefined : 'alert'}
          >
            {state.message.text}
            {state.message.getKey && (
              <>
                {' '}
                <a href={GET_KEY[service]} target="_blank" rel="noreferrer noopener">
                  Get a key
                </a>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

const GET_KEY: Record<KeyService, string> = {
  openrouter: 'https://openrouter.ai/settings/keys',
  tinyfish: 'https://tinyfish.ai',
};

/** Empties the key field after Save, so the key isn't left on the page. */
async function thenClear(
  ref: RefObject<HTMLInputElement | null>,
  saved: Promise<boolean>,
): Promise<void> {
  if ((await saved) && ref.current) ref.current.value = '';
}

function ConnectOpenRouter({ view, ctl }: StepProps) {
  const keyRef = useRef<HTMLInputElement>(null);
  const state = view.provider;
  const canContinue = ctl.canContinueWithKey('openrouter');
  const showModels = canContinue && view.models.length > 0;
  return (
    <Step
      headingKey={4}
      title="Connect OpenRouter"
      lead="Alex thinks with AI models through OpenRouter. You use your own OpenRouter account and pay it directly. Alex only uses hosts that promise not to keep your conversations."
      error={view.error}
      nav={
        <>
          <Back ctl={ctl} />
          <span className="su-sp" />
          {!canContinue && (
            <button
              type="button"
              className="su-btn quiet"
              disabled={view.busy}
              onClick={() => void ctl.later()}
            >
              I'll do this later
            </button>
          )}
          <button
            type="button"
            className="su-btn primary"
            disabled={!canContinue || view.busy || state.saving}
            onClick={() =>
              void thenClear(keyRef, ctl.continueProvider(keyRef.current?.value ?? ''))
            }
          >
            Continue
          </button>
        </>
      }
    >
      <div className="su-card">
        <KeyField
          service="openrouter"
          label="OpenRouter key"
          placeholder="sk-or-v1-…"
          state={state}
          ctl={ctl}
          inputRef={keyRef}
          help={
            <>
              Don't have one?{' '}
              <a href={GET_KEY.openrouter} target="_blank" rel="noreferrer noopener">
                Get a key from OpenRouter
              </a>
              : sign in → Keys → Create key, then copy it here. Your key is kept in your Mac's
              Keychain.
            </>
          }
        />
        {showModels && (
          <ModelPicker
            models={view.models}
            chosen={view.choices.defaultModel}
            disabled={ctl.fixedField('defaultModel')}
            onChoose={ctl.chooseModel}
          />
        )}
        {showModels && view.modelsError && (
          <p className="su-muted su-tip">
            Only the default model is listed for now: {view.modelsError}
          </p>
        )}
      </div>
    </Step>
  );
}

function ModelPicker({
  models,
  chosen,
  disabled,
  onChoose,
}: {
  models: ModelInfo[];
  chosen: string;
  disabled: boolean;
  onChoose: (id: string) => void;
}) {
  const [all, setAll] = useState(false);
  const [query, setQuery] = useState('');
  const short = models.filter((m) => m.tested || m.id === chosen);
  const needle = query.trim().toLowerCase();
  const shown = all
    ? models.filter(
        (m) => !needle || m.label.toLowerCase().includes(needle) || m.id.includes(needle),
      )
    : short;
  return (
    <fieldset className="su-models" disabled={disabled}>
      <legend>
        {disabled
          ? 'The default model was set when Annex was started'
          : 'Choose the default model (you can switch in any conversation)'}
      </legend>
      {all && (
        <input
          type="search"
          className="su-model-search"
          aria-label="Search models"
          placeholder="Search models"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      )}
      {shown.map((m) => (
        <label key={m.id} className="su-model">
          <input
            type="radio"
            name="su-model"
            value={m.id}
            checked={m.id === chosen}
            onChange={() => onChoose(m.id)}
          />
          <span>
            <b>{m.label}</b>
            <small>
              {m.description ? `${shortDescription(m.description)} ` : ''}
              {m.tested ? 'Tested with Alex.' : 'Not yet tested with Alex.'}
            </small>
          </span>
          <span className="su-price">
            {priceHint(m)
              ?.split(' · ')
              .map((line) => (
                <span key={line}>{line}</span>
              ))}
          </span>
        </label>
      ))}
      {all && shown.length === 0 && <p className="su-muted">No model matches “{query}”.</p>}
      {!all && models.length > short.length && (
        <button type="button" className="su-link" onClick={() => setAll(true)}>
          Choose another model…
        </button>
      )}
    </fieldset>
  );
}

function WebSearch({ view, ctl }: StepProps) {
  const keyRef = useRef<HTMLInputElement>(null);
  const state = view.search;
  const canContinue = ctl.canContinueWithKey('tinyfish');
  return (
    <Step
      headingKey={5}
      title={
        <>
          Web search <span className="su-optional">optional</span>
        </>
      }
      lead="Let Alex search the web for up-to-date facts. It reads short search results; it can't open web pages or download files."
      error={view.error}
      nav={
        <>
          <Back ctl={ctl} />
          <span className="su-sp" />
          <button
            type="button"
            className="su-btn quiet"
            disabled={view.busy}
            onClick={() => void ctl.skipSearch()}
          >
            Skip
          </button>
          <button
            type="button"
            className="su-btn primary"
            disabled={!canContinue || view.busy || state.saving}
            onClick={() => void thenClear(keyRef, ctl.continueSearch(keyRef.current?.value ?? ''))}
          >
            Continue
          </button>
        </>
      }
    >
      <div className="su-card">
        <KeyField
          service="tinyfish"
          label="TinyFish key"
          placeholder="Paste your key"
          state={state}
          ctl={ctl}
          inputRef={keyRef}
          help={
            <>
              <a href={GET_KEY.tinyfish} target="_blank" rel="noreferrer noopener">
                Get a TinyFish key
              </a>
              . Skip this and web search stays off; you can add it later in Settings.
            </>
          }
        />
      </div>
    </Step>
  );
}

function SpendingLimits({ view, ctl }: StepProps) {
  const model = view.models.find((m) => m.id === view.choices.defaultModel);
  const hint = budgetHint(model, view.choices.budget.dailyCapUsd);
  const limit = (field: 'conversation' | 'daily', label: string, def: string) => {
    const error = view.limits.errors[field];
    const fixed = ctl.fixedField(field === 'conversation' ? 'conversationCapUsd' : 'dailyCapUsd');
    return (
      <div className="su-card su-field">
        <label htmlFor={`su-limit-${field}`}>{label}</label>
        <input
          id={`su-limit-${field}`}
          type="text"
          inputMode="decimal"
          value={view.limits[field]}
          readOnly={fixed}
          aria-invalid={error ? true : undefined}
          aria-describedby={`su-limit-${field}-help`}
          onChange={(event) => ctl.setLimit(field, event.target.value)}
        />
        <small id={`su-limit-${field}-help`} className={error ? 'su-err-text' : undefined}>
          {error ?? (fixed ? 'Set when Annex was started' : `Default ${def}`)}
        </small>
      </div>
    );
  };
  return (
    <Step
      headingKey={6}
      title="Spending limits"
      lead="AI services charge per use. Alex stops before going over these limits, and tells you why."
      error={view.error}
      nav={
        <>
          <Back ctl={ctl} />
          <span className="su-sp" />
          <button
            type="button"
            className="su-btn quiet"
            disabled={view.busy}
            onClick={() => void ctl.skipLimits()}
          >
            Skip
          </button>
          <button
            type="button"
            className="su-btn primary"
            disabled={view.busy}
            onClick={() => void ctl.continueLimits()}
          >
            Continue
          </button>
        </>
      }
    >
      <div className="su-money">
        {limit('conversation', 'Per conversation', '$2')}
        {limit('daily', 'Per day', '$5')}
      </div>
      {hint && <div className="su-note ok su-good">{hint}</div>}
      <p className="su-muted su-tip">
        Tip: you can also set a limit on the key itself at OpenRouter, as a second safety net.
      </p>
    </Step>
  );
}

function Names({ view, ctl }: StepProps) {
  const { names } = view;
  return (
    <Step
      headingKey={7}
      title="Names"
      lead="What should your assistant be called? And what should Annex call you? You can change both later."
      error={view.error}
      nav={
        <>
          <Back ctl={ctl} />
          <span className="su-sp" />
          <button
            type="button"
            className="su-btn quiet"
            disabled={view.busy}
            onClick={() => void ctl.skipNames()}
          >
            Skip
          </button>
          <button
            type="button"
            className="su-btn primary"
            disabled={view.busy}
            onClick={() => void ctl.continueNames()}
          >
            Continue
          </button>
        </>
      }
    >
      <div className="su-card su-field">
        <label htmlFor="su-agent-name">Assistant's name</label>
        <input
          id="su-agent-name"
          type="text"
          maxLength={40}
          value={names.agent}
          readOnly={ctl.fixedField('agentName')}
          autoComplete="off"
          aria-invalid={names.errors.agent ? true : undefined}
          aria-describedby="su-agent-name-help"
          onChange={(event) => ctl.setName('agent', event.target.value)}
        />
        <small id="su-agent-name-help" className={names.errors.agent ? 'su-err-text' : undefined}>
          {names.errors.agent ??
            (ctl.fixedField('agentName')
              ? 'Set when Annex was started'
              : "Up to 40 letters, numbers, spaces, and . ' -")}
        </small>
      </div>
      <div className="su-card su-field su-gap">
        <label htmlFor="su-user-name">
          Your name <span className="su-faint">(optional)</span>
        </label>
        <input
          id="su-user-name"
          type="text"
          maxLength={40}
          value={names.user}
          readOnly={ctl.fixedField('yourName')}
          autoComplete="off"
          aria-invalid={names.errors.user ? true : undefined}
          aria-describedby="su-user-name-help"
          onChange={(event) => ctl.setName('user', event.target.value)}
        />
        <small id="su-user-name-help" className={names.errors.user ? 'su-err-text' : undefined}>
          {names.errors.user ??
            "Shown only in the menu at the bottom left, on this Mac. It isn't sent to the AI."}
        </small>
      </div>
    </Step>
  );
}

function Ready({ view, ctl }: StepProps) {
  const { choices, provider, search, sandbox } = view;
  const model = view.models.find((m) => m.id === choices.defaultModel);
  const connected = provider.card.saved;
  const change = (step: SetupStepNumber, what: string) => (
    <button
      type="button"
      className="su-link"
      onClick={() => ctl.change(step)}
      aria-label={`Change ${what}`}
    >
      Change
    </button>
  );
  return (
    <Step
      headingKey={8}
      title="You're ready"
      lead="Here's how Alex is set up. Change anything here or later in Settings."
      error={view.error}
      nav={
        <>
          <Back ctl={ctl} />
          <span className="su-sp" />
          <button
            type="button"
            className="su-btn primary"
            disabled={view.busy}
            onClick={() => void ctl.finish()}
          >
            {view.mode === 'again' ? 'Done' : 'Start your first conversation'}
          </button>
        </>
      }
    >
      <dl className="su-summary">
        <div>
          <dt>AI service</dt>
          <dd>
            {connected ? (
              <>
                OpenRouter · {model?.label ?? choices.defaultModel}{' '}
                <span className="su-faint">· key {maskedKey(provider.card.last4)}</span>
              </>
            ) : (
              <span className="su-warn-text">Not connected yet: Alex can't answer until it is</span>
            )}
          </dd>
          {change(4, 'AI service')}
        </div>
        <div>
          <dt>Web search</dt>
          <dd>
            {search.card.saved ? (
              <>
                On <span className="su-faint">· key {maskedKey(search.card.last4)}</span>
              </>
            ) : (
              'Off'
            )}
          </dd>
          {change(5, 'web search')}
        </div>
        <div>
          <dt>Spending limits</dt>
          <dd>
            {shortDollars(choices.budget.conversationCapUsd)} per conversation ·{' '}
            {shortDollars(choices.budget.dailyCapUsd)} per day
          </dd>
          {change(6, 'spending limits')}
        </div>
        <div>
          <dt>Names</dt>
          <dd>
            {choices.agentName}
            {choices.userName ? ` · you: ${choices.userName}` : ''}
          </dd>
          {change(7, 'names')}
        </div>
        <div>
          <dt>Alex's computer</dt>
          <dd>
            {sandbox.status === 'ready' ? (
              'Ready'
            ) : (
              <span className="su-warn-text">Not ready: Alex can only chat and search the web</span>
            )}
          </dd>
          {sandbox.status === 'ready' ? <span /> : change(3, "Alex's computer")}
        </div>
      </dl>
      <div className="su-ideas" role="group" aria-label="Starter ideas">
        {STARTER_IDEAS.map((idea) => (
          <button
            key={idea}
            type="button"
            disabled={!connected || view.busy}
            title={connected ? `Start with “${idea}”` : 'Connect OpenRouter first'}
            onClick={() => void ctl.finish(idea)}
          >
            {idea}
          </button>
        ))}
      </div>
    </Step>
  );
}
