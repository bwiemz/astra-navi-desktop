import type { LookupFunction } from "node:net";

/**
 * A stand-in for the DNS lookup of a connection: it always answers with the address that was
 * checked before, so a second lookup cannot lead somewhere else.
 *
 * The answer comes a step later, as that of a real lookup does. When there is no way to the
 * address (offline while the name is still known), connecting fails at once. Answered within the
 * call, that error comes before the request listens for it, and an error that nobody listens for
 * is one of the whole program.
 */
export function answerWithCheckedAddress(checked: {
  readonly address: string;
  readonly family: 4 | 6;
}): LookupFunction {
  const { address, family } = checked;
  return (_host, options, callback) => {
    queueMicrotask(() => {
      if (options.all) callback(null, [{ address, family }]);
      else callback(null, address, family);
    });
  };
}
