#!/usr/bin/env node
'use strict';
// Builds src/renderer/vendor/vosk.js from vosk-browser with one change: Emscripten's
// createNamedFunction (used only to give generated functions a readable name) is replaced
// with an equivalent that doesn't use `new Function`, so the app can keep a strict
// Content-Security-Policy without 'unsafe-eval'. Runs on install and before start.
const fs = require('fs');
const path = require('path');

const src = path.join(__dirname, '..', 'node_modules', 'vosk-browser', 'dist', 'vosk.js');
const outDir = path.join(__dirname, '..', 'src', 'renderer', 'vendor');
const out = path.join(outDir, 'vosk.js');

const ORIGINAL = /function createNamedFunction\(name,body\)\{name=makeLegalFunctionName\(name\);return new Function\("body","return function "\+name\+"\(\) \{\\n"\+'    "use strict";'\+"    return body\.apply\(this, arguments\);\\n"\+"\};\\n"\)\(body\)\}/;
const REPLACEMENT = 'function createNamedFunction(name,body){name=makeLegalFunctionName(name);var f=function(){"use strict";return body.apply(this,arguments)};try{Object.defineProperty(f,"name",{value:name})}catch(e){}return f}';

// Embind normally compiles a wrapper for each bound C++ function from a code string. These are the
// equivalent closure-based versions (what Emscripten itself uses when built without dynamic execution).
const CRAFT_INVOKER = 'function craftInvokerFunction(humanName,argTypes,classType,cppInvokerFunc,cppTargetFunc){var argCount=argTypes.length;if(argCount<2){throwBindingError("argTypes array size mismatch! Must at least get return value and \'this\' types!");}var isClassMethodFunc=argTypes[1]!==null&&classType!==null;var needsDestructorStack=false;for(var i=1;i<argTypes.length;++i){if(argTypes[i]!==null&&argTypes[i].destructorFunction===undefined){needsDestructorStack=true;break}}var returns=argTypes[0].name!=="void";var expected=argCount-2;return createNamedFunction(humanName,function(){if(arguments.length!==expected){throwBindingError("function "+humanName+" called with "+arguments.length+" arguments, expected "+expected+" args!");}var destructors=needsDestructorStack?[]:null;var wired=[cppTargetFunc];var thisWired;if(isClassMethodFunc){thisWired=argTypes[1].toWireType(destructors,this);wired.push(thisWired);}for(var i=0;i<expected;++i){wired.push(argTypes[i+2].toWireType(destructors,arguments[i]));}var rv=cppInvokerFunc.apply(null,wired);if(needsDestructorStack){runDestructors(destructors);}else{for(var i=isClassMethodFunc?1:2;i<argTypes.length;++i){var p=i===1?thisWired:wired[isClassMethodFunc?i:i-1];if(argTypes[i].destructorFunction!==null){argTypes[i].destructorFunction(p);}}}if(returns){return argTypes[0].fromWireType(rv);}})}';
const EMVAL_CALLER = 'function __emval_get_method_caller(argCount,argTypes){var types=__emval_lookupTypes(argCount,argTypes);var retType=types[0];var invokerFunction=function(handle,name,destructors,args){var offset=0;var a=[];for(var i=0;i<argCount-1;++i){a.push(types[1+i].readValueFromPointer(args+offset));offset+=types[i+1]["argPackAdvance"];}var rv=handle[name].apply(handle,a);for(var i=0;i<argCount-1;++i){if(types[i+1]["deleteObject"]){types[i+1].deleteObject(a[i]);}}if(!retType.isVoid){return retType.toWireType(destructors,rv)}};return __emval_addMethodCaller(invokerFunction)}';

/** Replace the whole function that starts with `start` (up to `next`), checking it's the expected one. */
function replaceFunction(code, start, next, mustContain, replacement) {
  const i = code.indexOf(start);
  const j = i < 0 ? -1 : code.indexOf(next, i);
  if (i < 0 || j < 0 || !code.slice(i, j).includes(mustContain)) throw new Error(`patch-vosk: ${start} not found as expected; vosk-browser changed. Update scripts/patch-vosk.js.`);
  return code.slice(0, i) + replacement + code.slice(j);
}

function build() {
  if (!fs.existsSync(src)) { console.error('patch-vosk: vosk-browser is not installed; run npm install.'); process.exit(1); }
  const st = fs.statSync(src);
  if (fs.existsSync(out) && fs.statSync(out).mtimeMs > Math.max(st.mtimeMs, fs.statSync(__filename).mtimeMs)) return; // up to date
  const bundle = fs.readFileSync(src, 'utf8');
  const m = bundle.match(/createBase64WorkerFactory\('([A-Za-z0-9+/=]+)'/);
  if (!m) throw new Error('patch-vosk: embedded worker not found; vosk-browser changed.');
  const worker = Buffer.from(m[1], 'base64').toString('latin1');
  if (!ORIGINAL.test(worker)) throw new Error('patch-vosk: createNamedFunction not found; vosk-browser changed. Update scripts/patch-vosk.js.');
  let patched = worker.replace(ORIGINAL, REPLACEMENT);
  patched = replaceFunction(patched, 'function craftInvokerFunction(', 'function heap32VectorToArray', 'new_(Function,args1)', CRAFT_INVOKER);
  patched = replaceFunction(patched, 'function __emval_get_method_caller(', 'function __emval_incref', 'new_(Function,params)', EMVAL_CALLER);
  if (/new Function\(|\beval\(|new_\(Function/.test(patched)) throw new Error('patch-vosk: the worker still compiles code from strings.');
  const b64 = Buffer.from(patched, 'latin1').toString('base64');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(out, `/* Generated by scripts/patch-vosk.js from vosk-browser (Apache-2.0). Do not edit. */\n${bundle.replace(m[1], b64)}`);
  console.log('patch-vosk: wrote', path.relative(process.cwd(), out));
}

build();
