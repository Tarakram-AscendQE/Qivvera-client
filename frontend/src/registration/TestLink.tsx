/** A test on GitHub, at the exact commit it was read from. Only its place when the repository is not known. */
export const TestLink = ({ repository, commit, path, line }: { repository: string | null; commit: string; path: string; line: number }) => (repository
  ? <a href={`https://github.com/${repository}/blob/${commit}/${path.split('/').map(encodeURIComponent).join('/')}#L${line}`} target="_blank" rel="noreferrer">{path}, line {line}</a>
  : <>{path}, line {line}</>
);
