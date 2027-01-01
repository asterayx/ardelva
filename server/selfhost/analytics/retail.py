"""Chen, D. (2012). Online Retail II. UCI. CC BY 4.0. doi:10.24432/C5CG6D."""
import hashlib
import json
import shutil
import sys
import tempfile
import urllib.request
import zipfile
from pathlib import Path

from stage import stage

url = 'https://archive.ics.uci.edu/static/public/502/online+retail+ii.zip'
sha256 = '572e36277c2390fbfde10664750731e0a86f55e33470d91919085f0408e67bfb'
root, org, space, *local = sys.argv[1:]
with tempfile.TemporaryDirectory() as tmp:
    if local:
        path = Path(local[0])
    else:
        path = Path(tmp, 'uci.zip')
        with urllib.request.urlopen(url, timeout=120) as src, path.open('wb') as out:
            shutil.copyfileobj(src, out)
    digest = hashlib.sha256()
    with path.open('rb') as src:
        for chunk in iter(lambda: src.read(1 << 20), b''):
            digest.update(chunk)
    if digest.hexdigest() != sha256:
        raise ValueError('unexpected UCI archive, verify upstream release')
    with zipfile.ZipFile(path) as archive:
        book = Path(archive.extract('online_retail_II.xlsx', tmp))
    print(stage(root, org, space, json.loads(Path(__file__).with_name('retail.json').read_text()), book))
