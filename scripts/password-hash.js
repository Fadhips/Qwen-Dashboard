import crypto from 'node:crypto';
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
rl.stdoutMuted = true;
rl._writeToOutput = function writeMuted(text) {
  if (!this.stdoutMuted) this.output.write(text);
};
process.stdout.write('Admin password (minimum 12 characters; input hidden): ');
rl.question('', (password) => {
  rl.stdoutMuted = false;
  rl.close();
  process.stdout.write('\n');
  if (password.length < 12) {
    console.error('Password must be at least 12 characters.');
    process.exit(1);
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  console.log('Copy this value into ADMIN_PASSWORD_HASH in your .env file:\n');
  console.log(`scrypt$${salt}$${hash}`);
});
