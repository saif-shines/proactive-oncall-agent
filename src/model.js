import { createOpenAI } from '@ai-sdk/openai';

// Picks the language model from config. Works with any server that speaks the
// OpenAI-compatible API: set MODEL_BASE_URL, and MODEL_API=chat if it only has
// /chat/completions. The key is passed explicitly so the env names stay MODEL_*.
// With no MODEL_API_KEY (a dry run), the model is a stand-in that fails each call with
// an error naming the variable, so no request leaves the machine.
export function modelFromConfig(config) {
  if (!config.modelApiKey) return missingKeyModel(config.modelName);
  const provider = createOpenAI({ apiKey: config.modelApiKey, baseURL: config.modelBaseUrl });
  return config.modelApi === 'chat' ? provider.chat(config.modelName) : provider(config.modelName);
}

function missingKeyModel(modelId) {
  const fail = async () => {
    throw new Error('No model call made: MODEL_API_KEY is not set. Set it in .env for a live investigation.');
  };
  return { specificationVersion: 'v4', provider: 'none', modelId, supportedUrls: {}, doGenerate: fail, doStream: fail };
}
