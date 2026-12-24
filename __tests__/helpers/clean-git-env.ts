/**
 * Environment for child processes: a git hook (pre-push) defines GIT_DIR/GIT_WORK_TREE and others; GIT_* is dropped
 * so that a child running in a temporary folder does not end up in the main repository.
 */
export function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key]
  return env
}
