"""Bounded observations from already confined workspace handles."""
import base64
import binascii
import fnmatch
import hashlib
import hmac
import io
import json
import os
import time

from PIL import Image
import regex

from confinement import Failure, revision


PAGE_BYTES = 4096
SEARCH_BYTES = 32 * 1024 * 1024
WINDOW_BYTES = 65536
MAX_LINE_BYTES = 1024 * 1024


class Cursor:
    """Only offsets and digests leave the executor. Bind them to the trusted view."""

    def __init__(self, workspace, name, args):
        selection = {k: v for k, v in args.items() if k != 'cursor'}
        if name == 'read_file':
            selection.pop('offset', None)
            if 'cursor' in args and 'offset' in args:
                raise Failure('invalid_cursor')
        identity = [workspace.binding, workspace.identity, workspace.scope, name, selection]
        self.key = hmac.digest(workspace.secret, json.dumps(identity, sort_keys=True).encode(), 'sha256')
        self.position = None
        if 'cursor' in args:
            try:
                token = base64.b64decode(args['cursor'], altchars=b'-_', validate=True)
                signature, payload = token[:32], token[32:]
                if not hmac.compare_digest(signature, hmac.digest(self.key, payload, 'sha256')):
                    raise Failure('invalid_cursor')
                expiry, self.position = json.loads(payload)
                if expiry <= time.time():
                    raise Failure('expired_cursor')
            except (ValueError, TypeError, binascii.Error) as error:
                raise Failure('invalid_cursor') from error

    def more(self, *position):
        payload = json.dumps([int(time.time()) + 300, position]).encode()
        token = hmac.digest(self.key, payload, 'sha256') + payload
        return dict(complete=False, nextCursor=base64.urlsafe_b64encode(token).decode())


def decode(raw):
    try:
        if b'\0' in raw:
            raise Failure('binary_file')
        return raw.decode('utf-8')
    except UnicodeDecodeError as error:
        raise Failure('invalid_utf8') from error


def fragment(handle, size):
    # At most three trailing bytes can belong to a split UTF-8 code point.
    raw = handle.readline(size + 1)
    if len(raw) <= size:
        return raw
    end = size
    while end > 0 and size - end < 4 and raw[end] & 0xc0 == 0x80:
        end -= 1
    handle.seek(end - len(raw), os.SEEK_CUR)
    return raw[:end]


def read_text(workspace, args, cursor):
    path = args['path']
    with workspace.file(path) as handle:
        observed = revision(handle)
        line = 1
        if cursor.position:
            prior, position, line = cursor.position
            if prior != observed:
                raise Failure('stale_cursor')
            handle.seek(position)
        while line < args.get('offset', 1):
            part = fragment(handle, WINDOW_BYTES)
            if not part:
                break
            decode(part)
            if part.endswith(b'\n'):
                line += 1

        start = line
        output = bytearray()
        limit = args.get('limit', 100)
        ended = False
        while line - start < limit and PAGE_BYTES - len(output) >= 4:
            part = fragment(handle, PAGE_BYTES - len(output))
            if not part:
                break
            output.extend(part)
            ended = part.endswith(b'\n')
            if ended:
                line += 1
        position = handle.tell()
        continuation = cursor.more(observed, position, line) if handle.read(1) else dict(complete=True)
        if revision(handle) != observed:
            raise Failure('conflict')
        return dict(path=path, revision=observed, startLine=start,
                    endLine=line - int(ended), content=decode(output), **continuation)


def read_image(workspace, path):
    with workspace.file(path) as handle:
        raw = handle.read(16 * 1024 * 1024 + 1)
    if len(raw) > 16 * 1024 * 1024:
        raise Failure('image_too_large')
    try:
        with Image.open(io.BytesIO(raw), formats=['PNG', 'JPEG', 'WEBP']) as source:
            width, height = source.size
            if width * height > 16000000 or max(width, height) > 16384:
                raise Failure('image_too_large')
            if getattr(source, 'is_animated', False):
                raise Failure('invalid_image')
            source.thumbnail((1024, 1024))
            preview = source.convert('RGB')
            # Re-encode only pixels. In particular, do not disclose embedded EXIF.
            preview.info.clear()
            buffer = io.BytesIO()
            preview.save(buffer, format='JPEG', quality=82)
            if buffer.tell() > 512 * 1024:
                raise Failure('image_too_large')
            return dict(path=path, revision=hashlib.sha256(raw).hexdigest(), width=width,
                        height=height, previewWidth=preview.width, previewHeight=preview.height,
                        scaled=preview.size != (width, height),
                        image=dict(mimeType='image/jpeg', data=base64.b64encode(buffer.getvalue()).decode()))
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError) as error:
        raise Failure('invalid_image') from error


def matches_path(path, pattern):
    parts = path.split('/')
    segments = pattern.split('/')
    # Each state is a pattern position. ** may consume zero or more whole components.
    states = {0}
    for part in parts:
        following = set()
        for index in states:
            while index < len(segments) and segments[index] == '**':
                following.add(index)
                index += 1
            if index < len(segments) and fnmatch.fnmatchcase(part, segments[index]):
                following.add(index + 1)
        states = following
    return any(all(s == '**' for s in segments[i:]) for i in states)


def incomplete(reason):
    return dict(complete=False, reason=reason, guidance='Narrow the path or pattern.')


def scan_file(handle, expression, position, line, budget, lines, available):
    handle.seek(position)
    while budget > 0:
        # Search whole logical lines so anchors and cross-block matches are correct.
        part = handle.readline(MAX_LINE_BYTES + 1)
        if len(part) > MAX_LINE_BYTES:
            raise Failure('line_too_long')
        if not part:
            return None, budget
        text = decode(part)
        budget -= len(part)
        match = expression.search(text.rstrip('\r\n'), timeout=0.025)
        if match:
            preview = text[max(0, match.start() - 40):match.start() + 96].rstrip('\r\n')
            result = dict(line=line, preview=preview)
            size = len(json.dumps(result))
            if size > available and lines:
                return (position, line), budget
            lines.append(result)
            available -= size
        position = handle.tell()
        if part.endswith(b'\n'):
            line += 1
    return (position, line), budget


def discover(workspace, name, args, cursor):
    root = args.get('path', workspace.scope)
    pattern = args['pattern']
    if not pattern or len(pattern) > 256:
        raise Failure('invalid_pattern')
    if name == 'grep':
        try:
            expression = regex.compile(pattern)
        except (regex.error, OverflowError, RecursionError, ValueError) as error:
            raise Failure('invalid_pattern') from error
    results = []
    page = {'entries' if name == 'glob' else 'matches': results}
    budget = SEARCH_BYTES
    available = 3600
    history = hashlib.sha256()
    resume, expected, position, line = cursor.position or (0, None, 0, 1)
    try:
        for index, (path, kind) in enumerate(workspace.entries(root, args.get('maxDepth', 64))):
            relative = path[len(root) + 1:] if root and path != root else path
            if name == 'glob':
                if args.get('type', 'file') not in (kind, 'both') or not matches_path(relative, pattern):
                    continue
            elif kind != 'file' or not matches_path(relative, args.get('include', '**')):
                continue
            history.update(json.dumps([path, kind]).encode())
            if name == 'glob':
                if index < resume:
                    continue
                if expected and expected != history.hexdigest():
                    raise Failure('stale_cursor')
                expected = None
                entry = dict(path=path, type=kind)
                available -= len(json.dumps(entry))
                if available < 0 and results:
                    return dict(**page, **cursor.more(index, history.hexdigest(), 0, 1))
                results.append(entry)
                continue

            with workspace.file(path) as handle:
                observed = revision(handle)
                history.update(observed.encode())
                if index < resume:
                    continue
                if expected and expected != history.hexdigest():
                    raise Failure('stale_cursor')
                expected = None
                lines = []
                group = dict(path=path, revision=observed, lines=lines)
                overhead = len(json.dumps(group))
                if available < overhead + 200 and results:
                    return dict(**page, **cursor.more(index, history.hexdigest(), 0, 1))
                try:
                    restart, budget = scan_file(handle, expression, position, line, budget,
                                                lines, available - overhead)
                except Failure as error:
                    if str(error) not in ('binary_file', 'invalid_utf8'):
                        raise
                    position, line = 0, 1
                    continue
                if observed != revision(handle):
                    raise Failure('conflict')
                if lines:
                    results.append(group)
                    available -= len(json.dumps(group))
                if restart:
                    return dict(**page, **cursor.more(index, history.hexdigest(), *restart))
                position, line = 0, 1
        if expected:
            raise Failure('stale_cursor')
        return dict(**page, complete=True)
    except Failure as error:
        if str(error) not in ('scan_limit', 'line_too_long'):
            raise
        return dict(**page, **incomplete(str(error)))
    except TimeoutError:
        return dict(**page, **incomplete('regex_timeout'))


def execute(workspace, name, args):
    cursor = Cursor(workspace, name, args)
    if name == 'read_file':
        return read_text(workspace, args, cursor)
    if name == 'read_image':
        return read_image(workspace, args['path'])
    if name in ('grep', 'glob'):
        return discover(workspace, name, args, cursor)
    raise Failure('denied')
