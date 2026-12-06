"""The chat model for one run (P-19: the application's own OpenRouter key and model).

- The key goes to this model object only: never os.environ, a log line or a stored record.
- The address is fixed (https://openrouter.ai/api/v1). The HTTP client ignores proxy variables, follows no redirect and
  has a timeout. The SDK's own retries are off: the runner's 2 retries per agent are the only ones (P-24).
- Never a default model: the author confirmed this exact model when starting the evaluation.
"""
from __future__ import annotations

import re

import httpx
from langchain_openai import ChatOpenAI
from pydantic import SecretStr

OPENROUTER = 'https://openrouter.ai/api/v1'
MODEL_ID = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$')


def openrouter_model(api_key: str, model: str, *, timeout: float = 120.0) -> ChatOpenAI:
    if not MODEL_ID.fullmatch(model or ''):
        raise ValueError('A model id such as anthropic/claude-sonnet-4.5 is required.')
    if not api_key:
        raise ValueError('The application\'s OpenRouter key is required.')
    client = httpx.Client(timeout=timeout, follow_redirects=False, trust_env=False)
    return ChatOpenAI(model=model, api_key=SecretStr(api_key), base_url=OPENROUTER, http_client=client, max_retries=0,
                      timeout=timeout, temperature=0, use_responses_api=False)
