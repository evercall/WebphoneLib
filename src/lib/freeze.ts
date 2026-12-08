/**
 * @hidden
 */

function getPropertyDescriptor<T extends object>(
  obj: T,
  name: string
): PropertyDescriptor | undefined {
  if (obj) {
    return (
      Object.getOwnPropertyDescriptor(obj, name) ||
      getPropertyDescriptor(Object.getPrototypeOf(obj), name)
    );
  }
}

/**
 * Create immutable proxies for all `properties` on `obj` proxying to `impl`.
 * @hidden
 */
export function createFrozenProxy<T extends object, K extends Extract<keyof T, string>>(
  obj: object,
  impl: T,
  properties: Readonly<K[]>
): Readonly<T> {
  const missingDescriptors = properties.filter(
    name => getPropertyDescriptor(impl, name) === undefined
  );

  if (missingDescriptors.length > 0) {
    throw new Error(
      `Implementation is not complete, missing properties: ${missingDescriptors.join(', ')}`
    );
  }

  return Object.freeze(
    properties.reduce((proxy, name) => {
      const desc = getPropertyDescriptor(impl, name);

      if ('value' in desc!) {
        if (typeof desc.value === 'function') {
          // @ts-expect-error Name is keyof proxy
          proxy[name] = desc.value.bind(impl);
        } else {
          // @ts-expect-error Name is keyof proxy
          proxy[name] = desc.value;
        }
        return proxy;
      } else {
        return Object.defineProperty(proxy, name, {
          get: desc!.get!.bind(impl)
        });
      }
    }, obj)
  ) as Readonly<T>;
}
