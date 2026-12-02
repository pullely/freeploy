<?php
// The AWS SDK's signer reads the clock with an unqualified time() in its namespace, so a function of that name here
// takes its place: a presigned URL is then signed at Carbon's (frozen) now, and two runs give the same URL. Only
// emitters require this file; nothing in Coolify's code changes.

namespace Aws\Signature;

function time(): int
{
    return \Illuminate\Support\Carbon::now()->getTimestamp();
}
