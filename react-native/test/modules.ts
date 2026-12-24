import Module from 'node:module';

/**
 * Lets `require(name)` in the SDK answer with a fake, as if the package were
 * installed. An `Error` is thrown, as a package without its native code does.
 * Returns the function that takes the fakes away again.
 */
export function installModules(fakes: Record<string, unknown>): () => void {
  const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
  const original = loader._load;
  loader._load = function load(request, ...rest) {
    if (!(request in fakes)) return original.call(this, request, ...rest);
    const fake = fakes[request];
    if (fake instanceof Error) throw fake;
    return fake;
  };
  return () => {
    loader._load = original;
  };
}
