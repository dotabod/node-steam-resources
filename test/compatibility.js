var assert = require('node:assert/strict');
var test = require('node:test');
var steam = require('..');
var dota = steam.GC.Dota.Internal;

test('SourceTV distinguishes an absent start_game from page zero', function() {
  var Response = dota.CMsgGCToClientFindTopSourceTVGamesResponse;
  assert.equal(Response.decode(Buffer.alloc(0)).start_game, null);
  assert.equal(Response.decode(new Response({ start_game: 0 }).toBuffer()).start_game, 0);
});

test('Steam and GC headers frame a protobuf and leave the following payload unread', function() {
  [steam.Internal.MsgHdrProtoBuf, steam.Internal.MsgGCHdrProtoBuf].forEach(function(Header) {
    var jobField = Header === steam.Internal.MsgHdrProtoBuf ? 'jobid_source' : 'job_id_source';
    var header = new Header({ msg: 42, proto: { [jobField]: '123' } });
    var bytes = header.toBuffer();
    var Envelope = steam.Internal.CMsgGCClient;
    var envelope = new Envelope({ payload: Buffer.concat([bytes, Buffer.from('payload')]) });
    var input = Envelope.decode(envelope.toBuffer()).payload;
    var decoded = Header.decode(input);
    assert.equal(decoded.msg, 42);
    assert.equal(decoded.proto[jobField].toString(), '123');
    assert.deepEqual(input.toBuffer(), Buffer.from('payload'));
  });
});

test('decoded bytes and unsigned 64-bit fields retain their legacy APIs', function() {
  var Multi = steam.Internal.CMsgMulti;
  var buffer = Buffer.from('abc');
  var multi = Multi.decode(new Multi({ message_body: buffer }).toBuffer());
  assert.deepEqual(multi.message_body.toBuffer(), buffer);
  assert.deepEqual(multi.toRaw(false, true).message_body, buffer);
  assert.equal(multi.toRaw(true, true).message_body, 'YWJj');
  var Msg = dota.CMsgSpectateFriendGame;
  var id = '18446744073709551615';
  var decoded = Msg.decode(new Msg({ steam_id: id }).toBuffer());
  assert.equal(decoded.toRaw(false, true).steam_id, id);
  assert.equal(steam.Internal.CMsgClientLogonResponse.decode(Buffer.alloc(0)).eresult, 2);
});

test('unified RPC accepts a request and decodes a binary reply', function() {
  return new Promise(function(resolve, reject) {
    steam.Unified.Internal.Player.GetGameBadgeLevels(function(name, request, reply) {
      assert.equal(name, '.Player.GetGameBadgeLevels');
      assert.ok(Buffer.isBuffer(request.toBuffer()));
      reply(null, Buffer.alloc(0));
    }, {}, function(error, response) {
      if (error) return reject(error);
      assert.ok(Buffer.isBuffer(response.toBuffer()));
      resolve();
    });
  });
});

test('minimal match details accepts a single match ID or a list', function() {
  var Request = dota.CMsgClientToGCMatchesMinimalRequest;
  assert.equal(new Request({ match_ids: 570 }).toBuffer().toString('hex'), '08ba04');
  assert.equal(new Request({ match_ids: 0 }).toBuffer().toString('hex'), '0800');
  assert.equal(new Request({ match_ids: [0, 570] }).toBuffer().toString('hex'), '080008ba04');
});
