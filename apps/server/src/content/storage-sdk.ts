import { createHmac } from 'node:crypto';
import { STORAGE_META_NAME, STORAGE_PROTOCOL_VERSION, STORAGE_SDK_PATH } from '@pinwall/shared';
import { Parser } from 'htmlparser2';
import { deriveKey } from '../lib/crypto.ts';
import { HEAD_SCAN_MAX_BYTES } from './annotator-inject.ts';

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

const HEAD_ELEMENTS = new Set([
  'base',
  'basefont',
  'bgsound',
  'head',
  'html',
  'link',
  'meta',
  'noframes',
  'noscript',
  'script',
  'style',
  'template',
  'title',
]);
const TEXT_ELEMENTS = new Set(['noframes', 'script', 'style', 'title']);
const NOT_WHITESPACE = /[^\t\n\f\r ]/;
const SCAN_CHUNK_BYTES = 65_536;

/**
 * True when the HTML head declares `<meta name="pinwall-storage" content="1">` (or `"true"` /
 * `"enabled"`). Existing artifacts without this meta tag stay byte-for-byte identical.
 */
export function hasStorageOptInMeta(html: Buffer): boolean {
  const utf16 = (html[0] === 0xff && html[1] === 0xfe) || (html[0] === 0xfe && html[1] === 0xff);
  if (utf16) return false;
  const start = html[0] === 0xef && html[1] === 0xbb && html[2] === 0xbf ? 3 : 0;

  let optedIn = false;
  let headEnded = false;
  let textElement: string | null = null;
  let skipped: { name: string; depth: number } | null = null;

  const parser = new Parser(
    {
      onopentag(name, attribs, isImplied) {
        if (headEnded || isImplied) return;
        if (skipped !== null) {
          if (name === 'template' && skipped.name === 'template') skipped.depth++;
          return;
        }
        if (!HEAD_ELEMENTS.has(name)) {
          headEnded = true;
          parser.pause();
          return;
        }
        if (name === 'noscript' || name === 'template') {
          skipped = { name, depth: 1 };
        } else if (TEXT_ELEMENTS.has(name)) {
          textElement = name;
        } else if (name === 'meta') {
          const metaName = attribs.name?.trim().toLowerCase();
          const content = attribs.content?.trim().toLowerCase();
          if (
            metaName === STORAGE_META_NAME &&
            (content === '1' || content === 'true' || content === 'enabled')
          ) {
            optedIn = true;
            headEnded = true;
            parser.pause();
          }
        }
      },
      onclosetag(name) {
        if (skipped !== null) {
          if (name === skipped.name && --skipped.depth === 0) skipped = null;
        } else if (name === textElement) {
          textElement = null;
        }
      },
      ontext(text) {
        if (headEnded || skipped !== null || textElement !== null) return;
        if (NOT_WHITESPACE.test(text)) {
          headEnded = true;
          parser.pause();
        }
      },
    },
    { lowerCaseTags: true, lowerCaseAttributeNames: true },
  );

  const limit = Math.min(html.length, start + HEAD_SCAN_MAX_BYTES);
  for (let at = start; at < limit && !headEnded; at += SCAN_CHUNK_BYTES) {
    parser.write(html.toString('latin1', at, Math.min(limit, at + SCAN_CHUNK_BYTES)));
  }
  return optedIn;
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
var isDirectFrame=false;
try{isDirectFrame=window.parent!==window&&window.parent===window.top;}catch(_e){isDirectFrame=false;}
var port=null;
var disconnected=false;
var seq=0;
var pending=new Map();
function failAll(code,message){
  disconnected=true;
  if(port){try{port.onmessage=null;port.close();}catch(_e){}port=null;}
  pending.forEach(function(item){clearTimeout(item.timer);item.reject(PinwallStorageError(code,message));});
  pending.clear();
}
function ensurePort(){
  if(PROOF===null||!isDirectFrame){return null;}
  if(disconnected){return null;}
  if(port){return port;}
  if(typeof MessageChannel!=="function"){return null;}
  var ch=new MessageChannel();
  port=ch.port1;
  port.onmessage=function(ev){
    var d=ev&&ev.data;
    if(!d||typeof d!=="object"||d.pinwallStorage!==PROTO){return;}
    if(d.type==="disconnected"){failAll("disconnected",d.reason||"Storage channel disconnected.");return;}
    if(d.type==="revoked"){return;}
    var id=d.id;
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
    failAll("unavailable","Could not connect to Pinwall storage host.");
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
      pending.delete(id);
      clearTimeout(timer);
      failAll("disconnected","Storage channel is closed.");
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
    if(value===undefined){return Promise.reject(PinwallStorageError("invalid_value","Value must be valid JSON (use null or delete())."));}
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
var existing=window.pinwall&&typeof window.pinwall==="object"?window.pinwall:{};
var api=Object.freeze(Object.assign({},existing,{storage:storage,StorageError:PinwallStorageError}));
try{
  Object.defineProperty(window,"pinwall",{value:api,writable:false,configurable:false,enumerable:true});
}catch(_e){
  window.pinwall=api;
}
})();
`;
  return Buffer.from(source, 'utf8');
}
