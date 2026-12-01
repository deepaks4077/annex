import { useEffect, useRef } from 'react';
import { SidebarToggle } from './SidebarLayout.tsx';
export function PrivacyScreen({ onDone }: { onDone: () => void }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  return (
    <div className="st-settings-screen">
      <header className="st-header">
        <SidebarToggle />
        <h1 className="st-title">Privacy</h1>
        <button className="st-ghost" onClick={onDone}>
          ← Back to Annex
        </button>
      </header>
      <article className="st-privacy-content">
        <h2 ref={heading} tabIndex={-1}>
          Your work stays yours
        </h2>
        <p>
          Annex runs on your Mac. It has no accounts or servers of its own and collects no usage
          data or crash reports.
        </p>
        <div className="st-settings-columns">
          <section className="st-settings-card">
            <h3>Stays on your Mac</h3>
            <ul>
              <li>Your conversations and settings</li>
              <li>Copies of folders you give Alex</li>
              <li>Alex’s computers and the files Alex makes</li>
              <li>Your keys, in the Mac’s Keychain</li>
              <li>Your name, if you set one</li>
            </ul>
          </section>
          <section className="st-settings-card">
            <h3>Sent only to services you set up</h3>
            <ul>
              <li>
                OpenRouter: your messages and what Alex reads for an answer, to private hosts only.
              </li>
              <li>TinyFish: Alex’s search words, if web search is on.</li>
            </ul>
          </section>
        </div>
        <h2>The AI service</h2>
        <p>
          To answer, Alex sends your messages and the parts of files it reads to OpenRouter. Annex
          only allows hosts that promise not to keep your data or train on it. If no private host is
          available, the answer fails instead of going elsewhere.
        </p>
        <h2>Web search</h2>
        <p>
          With a TinyFish key, Alex sends short search words to TinyFish and reads the results.
          Without a key, nothing is sent. Alex can read search results, but cannot open web pages or
          download files.
        </p>
        <h2>Custom instructions and memories</h2>
        <p>
          Your custom instructions and your memories (the ones you approve, add yourself, or let
          Alex save on its own) are stored on this Mac and sent to the AI service with your
          messages. Alex's web searches use words Alex writes; it's told to keep private details out
          of them. Forgetting a memory erases it from your memory list and from new conversations. A
          conversation keeps what you and Alex said in it, including memories Alex suggested or
          mentioned there, until you delete it. Your Mac's own backups, such as Time Machine, may
          keep older copies.
        </p>
        <h2>What Annex never does</h2>
        <ul>
          <li>Send usage data or crash reports to the people who make Annex.</li>
          <li>Check for updates or contact GitHub by itself.</li>
          <li>Show your keys in full again or write them to logs.</li>
          <li>Let Alex’s computer see your Mac or other devices on your network.</li>
          <li>Change the original files in folders you share.</li>
        </ul>
        <h2>Provided as is</h2>
        <p>
          Annex is free software under Apache 2.0, provided as is. Alex can make mistakes, so check
          anything important. AI and search services charge you directly, and you set the spending
          limits.
        </p>
      </article>
    </div>
  );
}
