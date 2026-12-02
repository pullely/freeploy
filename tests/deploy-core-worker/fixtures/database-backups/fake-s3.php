<?php
// A fake S3 endpoint for emit.php, which serves it with `php -S 127.0.0.1:9766 fake-s3.php`: every request is
// appended to the file FAKE_S3_LOG names, and answered with an empty ListObjectsV2 result (a GET) or 204 (a DELETE).
file_put_contents((string) getenv('FAKE_S3_LOG'), json_encode(['method' => $_SERVER['REQUEST_METHOD'], 'host' => $_SERVER['HTTP_HOST'] ?? '', 'uri' => $_SERVER['REQUEST_URI']])."\n", FILE_APPEND);
if ($_SERVER['REQUEST_METHOD'] === 'DELETE') {
    http_response_code(204);

    return;
}
header('Content-Type: application/xml');
echo '<?xml version="1.0" encoding="UTF-8"?>'."\n".'<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>bucket</Name><Prefix></Prefix><KeyCount>0</KeyCount><MaxKeys>1000</MaxKeys><Delimiter>/</Delimiter><IsTruncated>false</IsTruncated></ListBucketResult>';
