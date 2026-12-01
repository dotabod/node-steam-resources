var fs = require('fs');
var path = require('path');
var parse = require('csv-parse/sync').parse;
var protobuf = require('protobufjs');
var Steam = exports;

var PROTOBUFS_DIR = path.join(__dirname, 'protobufs');

var protos = parse(fs.readFileSync(__dirname + '/protogen/protos.csv', {
  encoding: 'ascii'
}), {
  columns: true
});

// one-off
Steam.GC = {
  Internal: loadProtoFiles(['../protogen/gc.proto'])
};

var namespaces = {};

protos.forEach(function(proto) {
  if (!namespaces[proto.Namespace])
    namespaces[proto.Namespace] = [];
  namespaces[proto.Namespace].push(proto.ProtoDir + '/' + proto.ProtoFileName);
});

for (var namespace in namespaces) {
  var obj = Steam;
  var prop = namespace.split('.').slice(1).reduce(function(last, next) {
    if (!obj[last])
      obj[last] = {};
    obj = obj[last];
    return next;
  });
  obj[prop] = loadProtoFiles(namespaces[namespace]);
}

require('./steam_language_parser');

// Loads a set of .proto files (paths relative to the protobufs/ directory) and
// returns a namespace tree matching the old protobufjs v4 Builder.build() output
// that consumers rely on (see convertNamespace below).
function loadProtoFiles(paths) {
  var root = new protobuf.Root();

  // The proto files use bare imports (e.g. `import "steammessages.proto";`).
  // Each game directory ships its own copy of the shared protos, so bare
  // imports must resolve relative to the importing file's directory (the
  // protobufjs default). The only exception is `google/protobuf/*`, which lives
  // once under protobufs/google and is referenced from every game directory.
  root.resolvePath = function(origin, target) {
    if (target.indexOf('google/') === 0)
      return path.join(PROTOBUFS_DIR, target);
    return protobuf.util.path.resolve(origin, target);
  };

  // keepCase preserves the proto field names (snake_case). protobufjs v6+
  // camel-cases field names by default, but the v4 Builder kept them as
  // declared, and consumers access fields by their original snake_case names.
  root.loadSync(paths.map(function(p) {
    return path.join(PROTOBUFS_DIR, p);
  }), { keepCase: true });
  root.resolveAll();

  return convertNamespace(root);
}

// protobufjs removed the v4/v5 "Builder" message API in v6. This project is
// consumed through that API (message classes with `new Msg(obj).toBuffer()` and
// static `Msg.decode(buffer)`, enums as plain `{ NAME: value }` objects), so the
// helpers below adapt the v7 reflection API (Root/Type/Enum) back to that shape
// and preserve the public interface exactly.

function convertNamespace(ns) {
  var out = {};
  ns.nestedArray.forEach(function(child) {
    // The imported google/protobuf/descriptor.proto types get pulled into every
    // root; the old v4 Builder output never surfaced them, so drop them.
    if (child.name === 'google')
      return;
    var converted = convert(child);
    if (converted !== undefined)
      out[child.name] = converted;
  });
  return out;
}

function convert(obj) {
  if (obj instanceof protobuf.Type)
    return makeMessageClass(obj);
  if (obj instanceof protobuf.Enum)
    return obj.values; // { NAME: number }, same shape as the old enum objects
  // Service extends Namespace, so it must be checked first. RPC services are not
  // part of the consumed message/enum surface and were never used, so skip them.
  if (obj instanceof protobuf.Service)
    return undefined;
  if (obj instanceof protobuf.Namespace)
    return convertNamespace(obj); // nested namespace / group
  return undefined; // other reflection objects are not exposed
}

function makeMessageClass(type) {
  // `new Msg(props)` builds a plain message carrier; field values are coerced to
  // wire types lazily in toBuffer() via type.fromObject (matching v4 semantics,
  // e.g. string -> Long, enum name -> number).
  function Message(props) {
    if (props)
      for (var key in props)
        if (Object.prototype.hasOwnProperty.call(props, key))
          this[key] = props[key];
  }

  // Static deserialisation. Accepts a Node Buffer / Uint8Array, and unwraps
  // ByteBuffer.js instances (which the old API also tolerated).
  Message.decode = function(buffer) {
    if (buffer && typeof buffer.toBuffer === 'function')
      buffer = buffer.toBuffer();
    return type.decode(buffer);
  };

  // Instance serialisation, matching the v4 `.toBuffer()` contract: returns a
  // Node Buffer.
  Message.prototype.toBuffer = function() {
    return Buffer.from(type.encode(type.fromObject(this)).finish());
  };

  // Expose nested types / enums as static properties, like the v4 build() tree.
  type.nestedArray.forEach(function(child) {
    var converted = convert(child);
    if (converted !== undefined)
      Message[child.name] = converted;
  });

  return Message;
}
