import _bootstrap  # noqa: F401
import asyncio
import contextlib
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

import httpx

from services import pipeline


class SelfCorrectionKeyTests(unittest.TestCase):
    def setUp(self):
        self.client = MagicMock()
        request = httpx.Request("POST", "https://openrouter.ai/api/v1/chat/completions")
        self.client.post = AsyncMock(return_value=httpx.Response(401, request=request))

        @contextlib.asynccontextmanager
        async def shared():
            yield self.client

        for p in (patch.object(pipeline, "shared_http_client", shared),
                  patch.object(pipeline, "_refused_correction_key", "")):
            p.start()
            self.addCleanup(p.stop)

    def correct(self, key):
        text = asyncio.run(pipeline.apply_self_correction("send it on Tuesday", llm_api_key=key))
        self.assertEqual(text, "send it on Tuesday")

    def test_refused_key_is_not_tried_again(self):
        self.correct("sk-or-old")
        self.correct("sk-or-old")
        self.assertEqual(self.client.post.await_count, 1)
        self.correct("sk-or-new")
        self.assertEqual(self.client.post.await_count, 2)

    def test_dicty_login_is_not_sent_to_openrouter(self):
        self.correct("eyJhbGciOi.eyJzdWIi.c2ln")
        self.client.post.assert_not_awaited()


if __name__ == "__main__":
    unittest.main()
