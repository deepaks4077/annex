const folder = 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z';
const paths = {
  folder,
  share: `${folder} M12 10v6M9 13h6`,
  file: 'M7 3h7l4 4v14H7zM14 3v4h4',
  lock: 'M8 11V8a4 4 0 0 1 8 0v3M7 11h10a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2z',
  search: 'M17 11a6 6 0 1 1-12 0 6 6 0 0 1 12 0zM16 16l4 4',
};

export function ShareIcon({ kind }: { kind: keyof typeof paths }) {
  return (
    <svg className={`st-share-icon st-share-icon-${kind}`} viewBox="0 0 24 24" aria-hidden="true">
      {kind === 'folder' && <path d={folder} fill="currentColor" opacity=".18" />}
      <path d={paths[kind]} fill="none" stroke="currentColor" strokeWidth="1.6" />
    </svg>
  );
}
