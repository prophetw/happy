type ModelEfforts = {
    currentModel?: string;
    models?: { model: string; effortOptions?: string[] }[];
};

/** Only the selected model's native catalog can authorize a reasoning level. */
export function codeBuddyModelEfforts(catalog: ModelEfforts | undefined, model: string): string[] | undefined {
    const selected = model === 'default' ? catalog?.currentModel : model;
    return catalog?.models?.find(entry => entry.model === selected)?.effortOptions;
}

export function defaultCodeBuddyEffort(efforts: readonly string[] | undefined): string | undefined {
    if (efforts?.includes('max')) return 'max';
    return efforts?.length === 1 && efforts[0] === 'high' ? 'high' : undefined;
}
