'use strict';
// JSON from a file that may have been written by Windows PowerShell (Out-File: UTF-16LE with a
// byte-order mark) or by anything else (UTF-8, with or without a BOM). The deploy kit's
// user.<network>.keys.json is written by run.ps1, and node's 'utf8' read of it is garbage.
const fs = require('fs');
module.exports = function readJson(file) {
  const buf = fs.readFileSync(file);
  let text;
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) text = buf.toString('utf16le', 2);
  else if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) text = Buffer.from(buf.subarray(2)).swap16().toString('utf16le');
  else text = buf.toString('utf8').replace(/^\uFEFF/, '');
  return JSON.parse(text);
};
