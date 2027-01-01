"""Customer-side requests. Never attach Ardelva credentials or follow off-site redirects."""

import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, build_opener

HOSTS = {"M05": {"www.nasa.gov", "science.nasa.gov"}, "M11": {"learn.microsoft.com"}}


def allowed(source, url):
    parts = urlsplit(url)
    if parts.scheme != "https" or parts.netloc not in HOSTS[source] or "\\" in url:
        raise ValueError("unexpected official URL " + url)
    return url


def downloader(source):
    class Official(HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            return super().redirect_request(req, fp, code, msg, headers, allowed(source, newurl))

    opener = build_opener(Official())
    opener.addheaders = [("User-Agent", "Ardelva-Knowledge/1.0"), ("Accept-Encoding", "identity")]

    def fetch(url, dest):
        allowed(source, url)
        dest.parent.mkdir(parents=True, exist_ok=True)
        if dest.is_file():
            return dest
        for attempt in range(3):
            try:
                with opener.open(url, timeout=90) as response:
                    data = response.read(6 * 1024 * 1024 + 1)
                if not data or len(data) > 6 * 1024 * 1024:
                    raise ValueError("invalid download size " + url)
                with dest.open("xb") as file:
                    file.write(data)
                return dest
            except (URLError, TimeoutError) as exc:
                if attempt == 2 or (isinstance(exc, HTTPError) and exc.code not in (429, 500, 502, 503, 504)):
                    raise ValueError(f"official download failed {url}: {exc}") from None
                time.sleep(2**attempt)

    return fetch
