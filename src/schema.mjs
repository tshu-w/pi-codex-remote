import { readFileSync } from 'node:fs';
import Ajv from 'ajv';

const read = name => JSON.parse(readFileSync(new URL(`../vendor/${name}`, import.meta.url), 'utf8'));
export const protocolMethods = read('codex-app-server.methods.json');
const ranges = { int32: [-(2 ** 31), 2 ** 31 - 1], uint8: [0, 255], uint16: [0, 65535], uint32: [0, 2 ** 32 - 1], int64: [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER], uint64: [0, Number.MAX_SAFE_INTEGER], uint: [0, Number.MAX_SAFE_INTEGER] };
let ajv;
const validators = new Map();

function validator(ref) {
  if (!ajv) {
    ajv = new Ajv({ strict: false, allErrors: true });
    for (const [n, [min, max]] of Object.entries(ranges)) ajv.addFormat(n, { type: 'number', validate: v => Number.isInteger(v) && v >= min && v <= max });
    ajv.addFormat('double', { type: 'number', validate: () => true });
    ajv.addSchema(read('codex-app-server.schema.json'), 'codex');
  }
  return validators.get(ref) ?? validators.set(ref, ajv.compile({ $ref: `codex${ref}` })).get(ref);
}

export function schemaViolation(msg, reqMethod) {
  if (msg.method && !Object.hasOwn(protocolMethods.notifications, msg.method)) return `${msg.method} is not a Codex ${protocolMethods.version} notification`;
  const ref = msg.method ? protocolMethods.notifications[msg.method] : msg.error === undefined ? protocolMethods.requests[reqMethod]?.response : null;
  if (!ref) return null;
  const validate = validator(ref);
  return validate(msg.method ? msg.params : msg.result) ? null : `${msg.method ?? `${reqMethod} response`}: ${ajv.errorsText(validate.errors, { dataVar: msg.method ? 'params' : 'result' })}`;
}
