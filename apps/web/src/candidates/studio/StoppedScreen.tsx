import { readPaperTheme } from './paper-theme.ts';

export function StoppedScreen() {
  return (
    <main className="ui-studio" data-theme={readPaperTheme()}>
      <div className="st-welcome st-locked">
        <h1>Annex has stopped</h1>
        <p>Your Annex data has been removed. Your own folders weren’t touched.</p>
        <p>You can now drag Annex to the Bin. Opening it again starts setup.</p>
      </div>
    </main>
  );
}
