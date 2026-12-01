var fs = require('fs');
var path = require('path');
var parse = require('csv-parse/sync').parse;
var protobuf = require('protobufjs');
var ByteBuffer = require('bytebuffer');
var classes = new WeakMap();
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
  if (obj instanceof protobuf.Service)
    return makeService(obj);
  if (obj instanceof protobuf.Namespace)
    return convertNamespace(obj); // nested namespace / group
  return undefined; // other reflection objects are not exposed
}

function makeMessageClass(type) {
  if (classes.has(type))
    return classes.get(type);

  function Message(props, decoded) {
    type.fieldsArray.forEach(function(field) {
      var value = props && Object.prototype.hasOwnProperty.call(props, field.name)
        ? props[field.name] : null;
      if (value == null && (decoded || field.required) && field.options && 'default' in field.options)
        value = field.defaultValue;
      if (field.repeated) {
        var items = value == null ? [] : [].concat(value);
        this[field.name] = items.map(function(item) { return fromField(field, item, decoded); });
      } else {
        this[field.name] = value == null ? null : fromField(field, value, decoded);
      }
    }, this);
    type.oneofsArray.forEach(function(group) {
      this[group.name] = group.oneof.find(function(name) { return this[name] != null; }, this) || null;
    }, this);
  }

  classes.set(type, Message);
  Message.decode = function(buffer) {
    var input = ByteBuffer.isByteBuffer(buffer) ? buffer.toBuffer() : buffer;
    var result = new Message(type.decode(input), true);
    if (ByteBuffer.isByteBuffer(buffer))
      buffer.offset = buffer.limit;
    return result;
  };

  Message.prototype.toRaw = function(binaryAsBase64, longsAsStrings) {
    var result = {};
    type.fieldsArray.forEach(function(field) {
      function raw(value) {
        if (value == null) return value;
        if (field.resolvedType instanceof protobuf.Enum)
          return field.resolvedType.valuesById[value] || value;
        if (field.resolvedType instanceof protobuf.Type)
          return value.toRaw(binaryAsBase64, longsAsStrings);
        if (ByteBuffer.isByteBuffer(value))
          return binaryAsBase64 ? value.toBase64() : value.toBuffer();
        if (field.long && longsAsStrings) return value.toString();
        return value;
      }
      var value = this[field.name];
      result[field.name] = field.repeated ? value.map(raw) : raw(value);
    }, this);
    type.oneofsArray.forEach(function(group) { result[group.name] = this[group.name]; }, this);
    return result;
  };

  Message.prototype.toBuffer = function() {
    return Buffer.from(type.encode(type.fromObject(this.toRaw(false, false))).finish());
  };

  Message.prototype.encode = function() {
    return ByteBuffer.wrap(this.toBuffer()).LE();
  };

  type.nestedArray.forEach(function(child) {
    var converted = convert(child);
    if (converted !== undefined)
      Message[child.name] = converted;
  });
  return Message;
}

function fromField(field, value, decoded) {
  if (field.resolvedType instanceof protobuf.Type) {
    var Nested = makeMessageClass(field.resolvedType);
    return value instanceof Nested ? value : new Nested(value, value instanceof field.resolvedType.ctor);
  }
  if (field.type === 'bytes') {
    var bytes = ByteBuffer.isByteBuffer(value) ? value : ByteBuffer.wrap(value, 'base64');
    return decoded ? bytes.LE() : bytes;
  }
  if (field.long) {
    var long = ByteBuffer.Long.fromValue(value);
    return field.type === 'uint64' || field.type === 'fixed64' ? long.toUnsigned() : long.toSigned();
  }
  if (field.resolvedType instanceof protobuf.Enum && typeof value === 'string')
    return field.resolvedType.values[value];
  return value;
}

function makeService(service) {
  function Service(rpcImpl) { this.rpcImpl = rpcImpl; }
  service.methodsArray.forEach(function(method) {
    var Request = makeMessageClass(method.resolvedRequestType);
    var Response = makeMessageClass(method.resolvedResponseType);
    Service.prototype[method.name] = function(request, callback) {
      try {
        if (ByteBuffer.isByteBuffer(request) || request instanceof Uint8Array)
          request = Request.decode(request);
        this.rpcImpl(method.fullName, request instanceof Request ? request : new Request(request), function(err, reply) {
          if (err) return callback(err);
          try {
            if (!(reply instanceof Response)) reply = Response.decode(reply);
          } catch (error) { return callback(error); }
          callback(null, reply);
        });
      } catch (error) { process.nextTick(callback, error); }
    };
    Service[method.name] = function(rpcImpl, request, callback) {
      new Service(rpcImpl)[method.name](request, callback);
    };
  });
  return Service;
}
