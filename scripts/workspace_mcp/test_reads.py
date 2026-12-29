import base64
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from confinement import Failure, Workspace
from workspace_io import execute


class ReadTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve() / 'workspace'
        self.root.mkdir()
        state = self.root.parent / 'state'
        state.mkdir(mode=0o700)
        stat = self.root.stat()
        config = dict(root=str(self.root), dev=str(stat.st_dev), ino=str(stat.st_ino),
                      state=str(state), scope='', tools=['glob', 'grep', 'read_image', 'read_file'],
                      binding='test', operationId='op', expiresAt=4102444800000, schemas={})
        self.workspace = Workspace(config)
        self.workspace.__enter__()
        self.addCleanup(self.workspace.__exit__, None, None, None)

    def call(self, name, **args):
        return execute(self.workspace, name, args)

    def test_pages(self):
        content = 'skip\r\n' + '界' * 10000 + '\r\nend'
        target = self.root / 't'
        target.write_bytes(content.encode())
        page = self.call('read_file', path='t', offset=2)
        first = page['nextCursor']
        with self.assertRaises(Failure):
            self.call('read_file', path='t', offset=1, cursor=first)
        with patch.object(self.workspace, 'binding', 'other'), self.assertRaises(Failure):
            self.call('read_file', path='t', cursor=first)
        with patch('time.time', return_value=4102444800), self.assertRaises(Failure):
            self.call('read_file', path='t', cursor=first)
        collected = page['content']
        while not page['complete']:
            page = self.call('read_file', path='t', cursor=page['nextCursor'])
            self.assertLessEqual(len(page['content'].encode()), 4096)
            collected += page['content']
        self.assertEqual(collected, content[6:])
        self.assertEqual(page['endLine'], 3)
        self.assertEqual(self.call('read_file', path='t', limit=1)['content'], 'skip\r\n')
        target.write_bytes(b'changed')
        with self.assertRaises(Failure):
            self.call('read_file', path='t', cursor=first)

    def test_search(self):
        (self.root / 'src').mkdir()
        (self.root / 'src/a').write_bytes(b'x\n' * 900 + b'x' * 90000 + b'late123')
        (self.root / '.env').write_bytes(b'late123')
        listing = self.call('glob', pattern='*', type='both', maxDepth=1)
        self.assertEqual(listing['entries'], [dict(path='src', type='directory')])
        result = self.call('grep', pattern='late[0-9]+', include='**/a')
        self.assertEqual(result['matches'][0]['lines'][0]['line'], 901)
        self.assertIn('late123', result['matches'][0]['lines'][0]['preview'])
        with self.assertRaises(Failure):
            self.call('grep', pattern='[')

    def test_search_pages(self):
        target = self.root / 'test'
        target.write_bytes(b'x\n' * 500)
        page = self.call('grep', pattern='x')
        numbers = []
        while True:
            self.assertLess(len(json.dumps(page)), 16384)
            numbers.extend(line['line'] for group in page['matches'] for line in group['lines'])
            if page['complete']:
                break
            page = self.call('grep', pattern='x', cursor=page['nextCursor'])
        self.assertEqual(numbers, list(range(1, 501)))

    def test_invalid(self):
        (self.root / 'bad').write_bytes(b'bad\xff')
        with self.assertRaises(Failure):
            self.call('read_file', path='bad')
        with self.assertRaises(Failure):
            self.call('read_image', path='bad')

    def test_preview(self):
        from PIL import Image
        Image.new('RGB', (2048, 1024)).save(self.root / 'example.png')
        result = self.call('read_image', path='example.png')
        self.assertTrue(result['scaled'])
        with Image.open(io.BytesIO(base64.b64decode(result['image']['data']))) as preview:
            self.assertEqual(preview.size, (result['previewWidth'], result['previewHeight']))

    def test_logical_line(self):
        target = self.root / 'text'
        target.write_bytes(b'x' * 65534 + b'needle')
        self.assertIn('needle', self.call('grep', pattern='needle')['matches'][0]['lines'][0]['preview'])
        self.assertEqual(self.call('grep', pattern='^edle')['matches'], [])
        target.write_bytes(b'x' * 2000000)
        self.assertEqual(self.call('grep', pattern='needle')['reason'], 'line_too_long')
