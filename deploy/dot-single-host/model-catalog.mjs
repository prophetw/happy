/** The installed Dot uses the standard Responses wire format for tool calls. */
export function standardResponsesCatalog(model) {
    return { models: [{
        slug: model, display_name: model === 'gpt-6.1-sol' ? 'GPT-6.1-Sol' : model,
        description: 'Happy Dot standard Responses model',
        base_instructions: 'Use the tools available to answer the user.',
        default_reasoning_level: 'low',
        supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']
            .map(effort => ({ effort, description: effort })),
        shell_type: 'default', visibility: 'list', supported_in_api: true, priority: 1,
        support_verbosity: false, truncation_policy: { mode: 'tokens', limit: 16000 },
        experimental_supported_tools: [], input_modalities: ['text'], use_responses_lite: false,
    }] };
}
