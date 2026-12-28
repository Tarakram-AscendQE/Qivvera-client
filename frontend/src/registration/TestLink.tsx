/** A test on GitHub, at the exact commit it was read from. */
export const TestLink = ({ repository, commit, path, line }: { repository: string; commit: string; path: string; line: number }) => (
  <a href={`https://github.com/${repository}/blob/${commit}/${path.split('/').map(encodeURIComponent).join('/')}#L${line}`} target="_blank" rel="noreferrer">{path}, line {line}</a>
);
