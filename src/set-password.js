/* Sets or resets the owner password from the command line — the way back in if
 * it is ever forgotten. Takes the password as an argument or on stdin so it can
 * stay out of your shell history:
 *
 *   npm run set-password -- 'new password'
 *   echo 'new password' | npm run set-password
 */

import { setPassword, hasPassword } from './auth.js';

const fromArgs = process.argv.slice(2).join(' ').trim();

const read = async () => {
  if (fromArgs) return fromArgs;
  if (process.stdin.isTTY) return '';
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  return input.trim();
};

const password = await read();

if (!password) {
  console.error("usage: npm run set-password -- 'your new password'");
  console.error("   or: echo 'your new password' | npm run set-password");
  process.exit(2);
}

const existed = hasPassword();
try {
  setPassword(password);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
console.log(existed ? 'Password changed. All devices have been signed out.' : 'Password set. Sign-in is now on.');
