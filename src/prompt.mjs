import readline from 'node:readline';

/**
 * Prompt without echoing typed characters, so a password never lands in the terminal
 * scrollback or in the shell history the way an inline argument would.
 */
export function promptHidden(question) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const stdout = process.stdout;

    if (!stdin.isTTY) {
      // Not a terminal: fall back to a plain line read (piped input).
      const rl = readline.createInterface({ input: stdin, output: stdout });
      rl.question(question, (answer) => {
        rl.close();
        resolve(answer);
      });
      return;
    }

    stdout.write(question);
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    let value = '';
    const cleanup = () => {
      stdin.removeListener('data', onData);
      stdin.setRawMode(Boolean(wasRaw));
      stdin.pause();
    };

    const onData = (char) => {
      switch (char) {
        case '\r':
        case '\n':
          cleanup();
          stdout.write('\n');
          resolve(value);
          return;
        case '\u0003': // Ctrl+C
          cleanup();
          stdout.write('\n');
          reject(new Error('Cancelled.'));
          return;
        case '\u007f': // Backspace
        case '\b':
          value = value.slice(0, -1);
          return;
        default:
          if (char >= ' ') value += char;
      }
    };

    stdin.on('data', onData);
  });
}

export function promptLine(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

export function readStdin() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}
