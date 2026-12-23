import { createHmac } from 'node:crypto';
import { STORAGE_PROTOCOL_VERSION, STORAGE_SDK_PATH } from '@pinwall/shared';
import { deriveKey } from '../lib/crypto.ts';

const HANDSHAKE_PURPOSE = 'personal-storage-handshake';

/**
 * Derives an unforgeable per-grant handshake proof bound to `grantToken`. Both the authenticated
 * review viewer (via `GET /preview`) and the sandboxed document's `__pinwall/storage.js` receive
 * this proof so an externally navigated page reusing the iframe's `WindowProxy` cannot connect.
 */
export function storageHandshakeProof(secretKey: Buffer, grantToken: string): string {
  return createHmac('sha256', deriveKey(secretKey, HANDSHAKE_PURPOSE))
    .update(grantToken)
    .digest('base64url');
}

/** Script tag injected for review HTML documents that explicitly opt in via `<meta name="pinwall-storage" content="1">`. */
export function storageSdkTag(baseUrl: string): string {
  return `<script src="${baseUrl}${STORAGE_SDK_PATH}" data-pinwall-storage></script>`;
}

/**
 * Generates the lightweight async `window.pinwall.storage` SDK script served at
 * `<grant base>/__pinwall/storage.js`.
 *
 * When `proof` is non-null (authenticated review grant of the current HTML version), the script
 * creates a dedicated `MessageChannel`, transfers `port2` with the grant-bound `proof` to the
 * immediate parent window (only when `window.parent === window.top`), and exchanges all subsequent
 * requests/responses exclusively over that dedicated `MessagePort` — never broadcasting data with
 * `postMessage('*')`. When `proof` is null (raw, share link, or historical version), the SDK
 * exposes the same API in an `unavailable` state.
 */
export function renderStorageSdkScript(proof: string | null): Buffer {
  const proofLiteral = proof === null ? 'null' : JSON.stringify(proof);
  const source = `(function(){
"use strict";
var PROTO=${STORAGE_PROTOCOL_VERSION};
var PROOF=${proofLiteral};
function PinwallStorageError(code,message,currentRevision){
  var err=new Error(message||code);
  err.name="PinwallStorageError";
  err.code=code;
  if(typeof currentRevision==="number"){err.currentRevision=currentRevision;}
  return err;
}
function isPlainJson(val,depth,seen){
  // Reject values nested deeper than 64 levels (prevents stack overflow from deeply nested objects).
  if(depth>64){return false;}
  if(val===null||typeof val==="boolean"||typeof val==="string"){return true;}
  // Reject NaN and +/-Infinity, which JSON cannot represent.
  if(typeof val==="number"){return Number.isFinite(val);}
  // Reject undefined, function, symbol and bigint.
  if(typeof val!=="object"){return false;}
  // Reject cyclic object/array graphs (e.g. a.self = a).
  if(seen.has(val)){return false;}
  if(Array.isArray(val)){
    seen.add(val);
    for(var i=0;i<val.length;i++){
      // Reject sparse arrays (e.g. new Array(2)) and invalid elements.
      if(!(i in val)||!isPlainJson(val[i],depth+1,seen)){seen.delete(val);return false;}
    }
    seen.delete(val);
    return true;
  }
  // Reject non-plain objects (Date, Map, Set, RegExp, Uint8Array, class instances) so structured
  // cloning and JSON serialization never silently coerce them into "{}" or strings.
  var proto=Object.getPrototypeOf(val);
  if(proto!==Object.prototype&&proto!==null){return false;}
  seen.add(val);
  var keys=Object.keys(val);
  for(var j=0;j<keys.length;j++){
    if(!isPlainJson(val[keys[j]],depth+1,seen)){seen.delete(val);return false;}
  }
  seen.delete(val);
  return true;
}
var isDirectFrame=false;
// Comparing window.parent/window.top can throw SecurityError in restricted cross-origin frames.
try{isDirectFrame=window.parent!==window&&window.parent===window.top;}catch(_e){isDirectFrame=false;}
var port=null;
var disconnected=false;
var seq=0;
var pending=new Map();
function resetPort(code,message,permanent){
  if(permanent){disconnected=true;}
  if(port){
    // Closing an already-detached MessagePort during document teardown can throw in some browsers.
    try{port.onmessage=null;port.close();}catch(_e){}
    port=null;
  }
  pending.forEach(function(item){clearTimeout(item.timer);item.reject(PinwallStorageError(code,message));});
  pending.clear();
}
function ensurePort(){
  if(PROOF===null||!isDirectFrame||disconnected){return null;}
  if(port){return port;}
  // Triggered if an artifact script deletes/shadows global MessageChannel before connecting.
  if(typeof MessageChannel!=="function"){return null;}
  var ch=new MessageChannel();
  port=ch.port1;
  port.onmessage=function(ev){
    var d=ev&&ev.data;
    // Ignore non-protocol messages (e.g. arbitrary payloads if the page interacts with the port).
    if(!d||typeof d!=="object"||d.pinwallStorage!==PROTO){return;}
    if(d.type==="disconnected"){resetPort("disconnected",d.reason||"Storage channel disconnected.",true);return;}
    if(d.type==="revoked"){resetPort("permission_required",d.reason||"Personal storage access was revoked.",false);return;}
    var id=d.id;
    // Ignore replies whose id does not match an in-flight request (e.g. late reply after timeout).
    if(typeof id!=="string"||!pending.has(id)){return;}
    var item=pending.get(id);
    pending.delete(id);
    clearTimeout(item.timer);
    if(d.ok){item.resolve(d.result);}
    else{
      var e=d.error||{};
      item.reject(PinwallStorageError(e.code||"unavailable",e.message||"Storage request failed.",e.currentRevision));
    }
  };
  try{
    window.parent.postMessage({pinwallStorage:PROTO,type:"connect",proof:PROOF},"*",[ch.port2]);
  }catch(_e){
    // Triggered if the parent window is detached or postMessage transfer fails during unload.
    resetPort("unavailable","Could not connect to Pinwall storage host.",true);
    return null;
  }
  return port;
}
function send(payload,timeoutMs){
  if(PROOF===null||!isDirectFrame){
    return Promise.reject(PinwallStorageError("unavailable","Personal storage is only available in the signed-in Pinwall review viewer on the current version."));
  }
  if(disconnected){
    return Promise.reject(PinwallStorageError("disconnected","Personal storage channel was closed."));
  }
  var p=ensurePort();
  if(!p){
    return Promise.reject(PinwallStorageError("unavailable","Personal storage is unavailable."));
  }
  var id="ps_"+(++seq);
  var msg=Object.assign({pinwallStorage:PROTO,id:id},payload);
  return new Promise(function(resolve,reject){
    var timer=setTimeout(function(){
      pending.delete(id);
      reject(PinwallStorageError("unavailable","Storage request timed out."));
    },timeoutMs||30000);
    pending.set(id,{resolve:resolve,reject:reject,timer:timer});
    try{p.postMessage(msg);}catch(_e){
      // Triggered if port.postMessage throws DataCloneError or if the port was closed concurrently.
      pending.delete(id);
      clearTimeout(timer);
      resetPort("disconnected","Storage channel is closed.",true);
      reject(PinwallStorageError("disconnected","Storage channel is closed."));
    }
  });
}
if(PROOF!==null&&isDirectFrame){ensurePort();}
var storage=Object.freeze({
  isAvailable:function(){return PROOF!==null&&isDirectFrame&&!disconnected;},
  getStatus:function(){
    if(PROOF===null||!isDirectFrame||disconnected){
      return Promise.resolve({available:false,granted:false,limits:null});
    }
    return send({op:"status"},10000);
  },
  requestAccess:function(){
    return send({op:"request_access"},300000).then(function(r){return Boolean(r&&r.granted);});
  },
  get:function(key){
    if(typeof key!=="string"){return Promise.reject(PinwallStorageError("invalid_key","Key must be a string."));}
    return send({op:"get",key:key});
  },
  set:function(key,value,options){
    if(typeof key!=="string"){return Promise.reject(PinwallStorageError("invalid_key","Key must be a string."));}
    if(!isPlainJson(value,0,new Set())){return Promise.reject(PinwallStorageError("invalid_value","Value must be plain JSON (null, boolean, finite number, string, array, or plain object)."));}
    var payload={op:"set",key:key,value:value};
    if(options&&typeof options==="object"&&options.expectedRevision!==undefined){
      payload.expectedRevision=options.expectedRevision;
    }
    return send(payload);
  },
  delete:function(key,options){
    if(typeof key!=="string"){return Promise.reject(PinwallStorageError("invalid_key","Key must be a string."));}
    var payload={op:"delete",key:key};
    if(options&&typeof options==="object"&&options.expectedRevision!==undefined){
      payload.expectedRevision=options.expectedRevision;
    }
    return send(payload);
  },
  keys:function(options){
    var payload={op:"keys"};
    if(options&&typeof options==="object"){
      if(options.prefix!==undefined){payload.prefix=options.prefix;}
      if(options.limit!==undefined){payload.limit=options.limit;}
      if(options.cursor!==undefined){payload.cursor=options.cursor;}
    }
    return send(payload);
  }
});
// Preserve other properties if the page pre-created a plain window.pinwall namespace object.
var existing=window.pinwall&&typeof window.pinwall==="object"?window.pinwall:{};
var api=Object.freeze(Object.assign({},existing,{storage:storage,StorageError:PinwallStorageError}));
try{
  Object.defineProperty(window,"pinwall",{value:api,writable:false,configurable:false,enumerable:true});
}catch(_e){
  // Triggered if the page previously defined window.pinwall as non-configurable (writable: true).
  window.pinwall=api;
}
})();
`;
  return Buffer.from(source, 'utf8');
}
