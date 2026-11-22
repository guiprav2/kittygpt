let isNode = typeof process !== 'undefined' && !!process.versions?.node;
let [path, url, ts, crypto] = isNode
  ? await Promise.all([import('node:path'), import('node:url'), import('typescript'), import('node:crypto')])
  : [];
let randomUUID = () => {
  let source = crypto || globalThis.crypto;
  if (source.randomUUID) return source.randomUUID();
  let bytes = source.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  let hex = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

let values = globalThis.ootInstances ??= Object.create(null);
let references = new Map(Object.entries(values).map(([uuid, value]) => [value, uuid]));
let uuidParameter = {
  type: 'string',
  description: 'A UUID or an "@{{uuid}}" reference returned by these tools. "@{{global}}" (or "global") targets globalThis without an import.',
};
let jsonValue = {
  type: ['string', 'number', 'boolean', 'null', 'array', 'object'],
  items: {},
  additionalProperties: true,
  description: 'Any JSON value. Exact "@{{uuid}}" strings resolve to referenced values, including inside arrays and objects.',
};

let importTool = {
  description: 'Import a module in the current runtime and return a reference to its exports. In Node, accepts package names, node: built-ins, file: URLs, and paths relative to the working directory. In browsers, uses native module imports relative to oot2.js. Use obj_list_props and obj_get_methods to discover exports, then obj_new to construct a class. Use "@{{global}}" to access globalThis without importing; use obj_new with value to create plain objects or arrays.',
  parameters: schema({ specifier: { type: 'string', description: 'Module specifier, e.g. "jsdom", "node:path", or "./module.js".' } }, ['specifier']),
  async handler({ specifier }) {
    if (isNode && (path.isAbsolute(specifier) || specifier.startsWith('./') || specifier.startsWith('../'))) {
      specifier = url.pathToFileURL(path.resolve(specifier)).href;
    }
    return encode(await import(specifier));
  },
};

export { importTool as import };

export let obj_new = {
  description: 'Create an object and return its stable "@{{uuid}}" reference. For a plain object or array, pass value, e.g. {"value":{"a":1,"b":2}}; no import is needed. With no arguments, creates {}. To construct an imported class, pass its module uuid, class_name (e.g. "JSDOM"), and positional args. Alternatively pass a constructor function uuid and omit class_name. Use either value or constructor arguments. Nested "@{{uuid}}" references in value or args preserve object identity. The new instance is not awaited.',
  parameters: schema({
    value: { ...jsonValue, type: ['object', 'array'], description: 'Initial plain object or array, e.g. {"a":1,"b":2}. Defaults to {} when uuid is omitted. Nested references are resolved.' },
    uuid: { ...uuidParameter, description: 'Reference to a constructor function or an object/module containing the class named by class_name. Omit when creating a plain object or array.' },
    class_name: { type: 'string', description: 'Name of the constructor on the referenced object/module, e.g. "JSDOM". Omit if uuid already references the constructor.' },
    args: { type: 'array', items: jsonValue, description: 'Positional constructor arguments; defaults to []. Requires uuid.' },
  }, []),
  handler(input = {}) {
    if (Object.hasOwn(input, 'uuid')) {
      if (Object.hasOwn(input, 'value')) throw new Error('oot2: use either value or constructor arguments');
      let obj = objectFor(input.uuid);
      let fn = input.class_name === undefined ? obj : Reflect.get(obj, input.class_name);
      if (typeof fn !== 'function') throw new Error(`oot2: ${input.class_name ?? 'referenced value'} is not a constructor`);
      let args = input.args === undefined ? [] : input.args;
      if (!Array.isArray(args)) throw new Error('oot2: args must be an array');
      return encode(Reflect.construct(fn, decode(args)));
    }
    if (Object.hasOwn(input, 'class_name') || Object.hasOwn(input, 'args')) {
      throw new Error('oot2: constructor arguments require uuid');
    }
    let value = Object.hasOwn(input, 'value') ? input.value : {};
    if (value === null || typeof value !== 'object') throw new Error('oot2: value must be an object or array');
    return encode(decode(value));
  },
};

export let obj_get_methods = {
  description: 'List callable properties, including inherited methods and exported classes, without invoking getters. Each entry has a name and parameter declarations when available (null for native or unreadable signatures). A name of null describes the referenced function itself. When a class defines an optional schema map (Class.schema[methodName], or Class.schema on the class itself), or a function defines fn.schema, the entry includes that schema. Use it for argument shapes. Use obj_call_method to call functions or methods, and obj_new to construct classes.',
  parameters: schema({ uuid: uuidParameter }, ['uuid']),
  handler({ uuid }) {
    let obj = objectFor(uuid);
    let methods = [];
    if (typeof obj === 'function') methods.push(methodInfo(null, obj, obj));
    for (let [name, descriptor] of descriptors(obj)) {
      if (typeof descriptor.value === 'function') methods.push(methodInfo(name, descriptor.value, obj));
    }
    return methods;
  },
};

export let obj_call_method = {
  description: 'Call a named method with its owning object as this, or omit method to call a referenced function directly. Use obj_new to create plain objects, arrays, or class instances. args is a positional array; nested "@{{uuid}}" references resolve before invocation. Calls await promises. Returned objects, arrays, and functions become stable references; use obj_list_props and obj_get_values to inspect them.',
  parameters: schema({
    uuid: uuidParameter,
    method: { type: 'string', description: 'Method or exported function/class name. Omit to invoke the referenced function itself.' },
    args: { type: 'array', items: jsonValue, description: 'Positional arguments; defaults to [].' },
    construct: { type: 'boolean', default: false, description: 'Legacy construction option; prefer obj_new for constructing instances.' },
  }, ['uuid']),
  async handler({ uuid, method, args = [], construct = false }) {
    let obj = objectFor(uuid);
    let fn = method === undefined ? obj : Reflect.get(obj, method);
    if (typeof fn !== 'function') throw new Error(`oot2: ${method ?? 'referenced value'} is not callable`);
    if (!Array.isArray(args)) throw new Error('oot2: args must be an array');
    let resolved = decode(args);
    if (construct) return encode(Reflect.construct(fn, resolved));
    return encode(await Reflect.apply(fn, method === undefined ? undefined : obj, resolved));
  },
};

export let obj_list_props = {
  description: 'List non-method property names on any referenced object, including inherited and non-enumerable properties and getters. Discovery does not invoke getters. Use obj_get_methods for callable properties, including exported classes. Symbol keys are not included.',
  parameters: schema({ uuid: uuidParameter }, ['uuid']),
  handler({ uuid }) {
    return [...descriptors(objectFor(uuid))]
      .filter(([, descriptor]) => typeof descriptor.value !== 'function')
      .map(([name]) => name);
  },
};

export let obj_get_values = {
  description: 'Read properties by name or dotted path, e.g. props: ["document.title"]. Always pass props as an array, even for one property. Returns an object mapping each supplied path to its value or reference. Escape a literal dot as "\\." and a literal backslash as "\\\\". Intermediate properties must exist. Only requested getters are invoked. Objects and non-JSON primitives become stable "@{{uuid}}" references. "@{{global}}" targets globalThis.',
  parameters: schema({
    uuid: uuidParameter,
    props: { type: 'array', items: { type: 'string' }, description: 'Names or dotted paths to read in one call. Returns an object mapping each supplied path to its value or reference.' },
  }, ['uuid', 'props']),
  handler({ uuid, props }) {
    let obj = objectFor(uuid);
    if (!Array.isArray(props) || props.some(name => typeof name !== 'string')) {
      throw new Error('oot2: props must be an array of property names');
    }
    return Object.fromEntries(props.map(name => [name, encode(readPath(obj, name))]));
  },
};

export let obj_set_values = {
  description: 'Set properties by name or dotted path, e.g. props: [{"property":"document.title","value":"Hello"}]. Always pass props as an array, even for one property. Escape a literal dot as "\\." and a literal backslash as "\\\\". Intermediate properties must already exist and be objects; they are not created. Resolves nested "@{{uuid}}" references and preserves identity. "@{{global}}" targets globalThis. Writes run in order; earlier writes remain if a later setter fails. Returns { ok: true }.',
  parameters: schema({
    uuid: uuidParameter,
    props: { type: 'array', items: schema({ property: { type: 'string' }, value: jsonValue }, ['property', 'value']), description: 'Properties or dotted paths and values to assign in order.' },
  }, ['uuid', 'props']),
  handler({ uuid, props }) {
    let obj = objectFor(uuid);
    if (!Array.isArray(props)) throw new Error('oot2: props must be an array of property/value entries');
    let assignments = props.map(entry => {
      if (!entry || typeof entry.property !== 'string' || !Object.hasOwn(entry, 'value')) {
        throw new Error('oot2: each assignment requires a string property and a value');
      }
      return [entry.property, pathSegments(entry.property), decode(entry.value)];
    });
    for (let [property, segments, value] of assignments) {
      let target = obj;
      for (let segment of segments.slice(0, -1)) {
        if (!Reflect.has(target, segment)) throw new Error(`oot2: no property ${property}`);
        target = Reflect.get(target, segment);
        if (target === null || (typeof target !== 'object' && typeof target !== 'function')) {
          throw new Error(`oot2: ${property} has a non-object intermediate property`);
        }
      }
      if (!Reflect.set(target, segments.at(-1), value)) throw new Error(`oot2: cannot set property ${property}`);
    }
    return { ok: true };
  },
};

function schema(properties, required) {
  return { type: 'object', properties, required, additionalProperties: false };
}

function pathSegments(property) {
  if (typeof property !== 'string') throw new Error('oot2: property names must be strings');
  if (property === '') return [''];
  let segments = [];
  let segment = '';
  for (let index = 0; index < property.length; index++) {
    let character = property[index];
    if (character === '\\' && (property[index + 1] === '.' || property[index + 1] === '\\')) {
      segment += property[++index];
    } else if (character === '.') {
      if (!segment) throw new Error(`oot2: invalid property path ${property}`);
      segments.push(segment);
      segment = '';
    } else {
      segment += character;
    }
  }
  if (!segment) throw new Error(`oot2: invalid property path ${property}`);
  segments.push(segment);
  return segments;
}

function readPath(obj, property) {
  let value = obj;
  for (let segment of pathSegments(property)) {
    if (value === null || value === undefined || !Reflect.has(Object(value), segment)) {
      throw new Error(`oot2: no property ${property}`);
    }
    value = Reflect.get(Object(value), segment);
  }
  return value;
}

function encode(value) {
  if (value === globalThis) return '@{{global}}';
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) return value;
  let uuid = references.get(value);
  if (uuid === undefined) {
    uuid = randomUUID();
    references.set(value, uuid);
    values[uuid] = value;
  }
  return `@{{${uuid}}}`;
}

function valueFor(reference) {
  let match = typeof reference === 'string' && /^@\{\{([^{}]+)\}\}$/.exec(reference);
  let uuid = match ? match[1] : reference;
  if (uuid === 'global') return globalThis;
  if (uuid.startsWith('(')) {
    return new Function(...uuid.slice(1, uuid.indexOf(')')).slit(', '), uuid.slice(uuid.indexOf('=> {') + 4, -1));
  }
  if (!Object.hasOwn(values, uuid)) throw new Error(`oot2: unknown reference ${reference}`);
  return values[uuid];
}

function objectFor(reference) {
  let value = valueFor(reference);
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
    throw new Error(`oot2: ${reference} does not reference an object or function`);
  }
  return value;
}

function decode(value) {
  if (typeof value === 'string' && /^@\{\{([^{}]+)\}\}$/.test(value)) return valueFor(value);
  if (Array.isArray(value)) return value.map(decode);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decode(item)]));
  }
  return value;
}

function* descriptors(obj) {
  let seen = new Set();
  for (let current = obj; current !== null; current = Object.getPrototypeOf(current)) {
    for (let name of Object.getOwnPropertyNames(current)) {
      if (seen.has(name)) continue;
      seen.add(name);
      let descriptor = Object.getOwnPropertyDescriptor(current, name);
      if (descriptor) yield [name, descriptor];
    }
  }
}

function plainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function schemaField(host, key) {
  if (!host || !plainObject(host.schema) || !Object.hasOwn(host.schema, key)) return null;
  let hint = host.schema[key];
  if (!plainObject(hint)) return null;
  return hint;
}

function lookupSchema(name, fn, owner) {
  if (typeof name === 'string') {
    let host = typeof owner === 'function' ? owner : owner?.constructor;
    while (host && host !== Function.prototype && host !== Object.prototype) {
      let hint = schemaField(host, name);
      if (hint) return hint;
      host = Object.getPrototypeOf(host);
    }
  }
  if (Object.hasOwn(fn, 'schema') && plainObject(fn.schema)) return fn.schema;
  return null;
}

function readParameters(fn) {
  if (!ts) return null;
  let source = Function.prototype.toString.call(fn);
  for (let asMethod of [false, true]) {
    let text = asMethod ? `let value = class { ${source} };` : `let value = ${source};`;
    let file = ts.createSourceFile('method.js', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    if (file.parseDiagnostics.length) continue;
    let statement = file.statements[0];
    if (!statement || !ts.isVariableStatement(statement)) continue;
    let node = statement.declarationList.declarations[0]?.initializer;
    if (node && ts.isClassExpression(node)) {
      node = node.members.find(member => asMethod ? ts.isMethodDeclaration(member) : ts.isConstructorDeclaration(member));
    }
    if (node?.parameters) return node.parameters.map(parameter => parameter.getText(file));
  }
  return null;
}

function methodInfo(name, fn, owner) {
  let info = { name, parameters: readParameters(fn) };
  let hint = lookupSchema(name, fn, owner);
  if (hint) info.schema = hint;
  return info;
}
