// One structured JSON line per stage. Callers pass only the fields they mean to log;
// as a second guard, any configured secret value found in a line is replaced.
export function createLogger({ write = (line) => process.stdout.write(line + '\n'), secrets = [], clock = Date.now } = {}) {
  const known = secrets.filter((s) => typeof s === 'string' && s.length >= 4);
  return function log(stage, fields = {}) {
    let line = JSON.stringify({ time: new Date(clock()).toISOString(), stage, ...fields });
    for (const secret of known) line = line.split(secret).join('[redacted]');
    write(line);
  };
}
