/** Structured one-line JSON logs. Keys the operator greps for: checkpoint_lag, retry_scheduled, rollback. */
export type Fields = Record<string, unknown>;
export interface Logger { info(msg: string, f?: Fields): void; warn(msg: string, f?: Fields): void; error(msg: string, f?: Fields): void }
const emit = (level: string) => (msg: string, f: Fields = {}) =>
  process.stdout.write(JSON.stringify({ t: new Date().toISOString(), level, msg, ...f, }, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) + "\n");
export const logger: Logger = { info: emit("info"), warn: emit("warn"), error: emit("error") };
export const silentLogger: Logger = { info() {}, warn() {}, error() {} };
