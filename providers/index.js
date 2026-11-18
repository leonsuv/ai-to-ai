import openrouter from './openrouter.js';
// Später: import claudeCli from './claude-cli.js';  (spawnt `claude -p --model haiku ...`)

export const providers = Object.fromEntries([openrouter].map((p) => [p.id, p]));
