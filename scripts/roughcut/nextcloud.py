"""Nextcloud の WebDAV（NEXTCLOUD_URL / NEXTCLOUD_USER / NEXTCLOUD_APP_PASSWORD）"""
import os, shutil, urllib.parse, urllib.request, base64

ROOT = '2020_ImageCast'


def _url(path):
    base = os.environ['NEXTCLOUD_URL'].rstrip('/')
    user = os.environ['NEXTCLOUD_USER']
    return f"{base}/remote.php/dav/files/{urllib.parse.quote(user)}/{urllib.parse.quote(path)}"


def _req(method, path, data=None, headers=None):
    auth = base64.b64encode(f"{os.environ['NEXTCLOUD_USER']}:{os.environ['NEXTCLOUD_APP_PASSWORD']}".encode()).decode()
    h = {'Authorization': f'Basic {auth}', 'User-Agent': 'imagecaster-roughcut/1', **(headers or {})}
    return urllib.request.Request(_url(path), data=data, method=method, headers=h)


def download(path, dst):
    with urllib.request.urlopen(_req('GET', path), timeout=600) as r, open(dst, 'wb') as f:
        shutil.copyfileobj(r, f, 1 << 20)
    return dst


def exists(path):
    try:
        with urllib.request.urlopen(_req('HEAD', path), timeout=60):
            return True
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return False
        raise


def upload_new(path, src):
    """既にあれば上書きせずに False を返す"""
    size = os.path.getsize(src)
    with open(src, 'rb') as f:
        req = _req('PUT', path, data=f, headers={'If-None-Match': '*', 'Content-Length': str(size)})
        try:
            with urllib.request.urlopen(req, timeout=1800):
                return True
        except urllib.error.HTTPError as e:
            if e.code == 412:
                return False
            raise
