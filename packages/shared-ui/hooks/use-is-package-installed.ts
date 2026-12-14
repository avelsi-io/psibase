import { useEffect } from "react";

import { readCachedEntry, writeCached } from "@shared/lib/local-cache";
import { packages, usePluginFunctionQuery } from "@shared/lib/plugins";
import { zInstalledPackageMeta } from "@shared/lib/schemas/installed-package";

type Options = {
    enabled?: boolean;
};

const INSTALLED_PACKAGES_CACHE_KEY = "installedPackages";
const INSTALLED_PACKAGES_STALE_TIME_MS = 10 * 60 * 1000;

function readInstalledPackagesEntry() {
    const entry = readCachedEntry<unknown>(INSTALLED_PACKAGES_CACHE_KEY);
    if (!entry) return undefined;
    const parsed = zInstalledPackageMeta.array().safeParse(entry.value);
    return parsed.success
        ? { value: parsed.data, savedAt: entry.savedAt }
        : undefined;
}

export const useIsPackageInstalled = (
    packageName: string,
    { enabled }: Options = { enabled: true },
) => {
    const result = usePluginFunctionQuery(
        packages.queries.getInstalledPackages,
        [],
        {
            enabled,
            initialData: () => readInstalledPackagesEntry()?.value,
            initialDataUpdatedAt: () =>
                readInstalledPackagesEntry()?.savedAt ?? 0,
            staleTime: INSTALLED_PACKAGES_STALE_TIME_MS,
        },
    );

    useEffect(() => {
        const cachedSavedAt = readInstalledPackagesEntry()?.savedAt ?? 0;
        if (result.data && result.dataUpdatedAt > cachedSavedAt) {
            writeCached(INSTALLED_PACKAGES_CACHE_KEY, result.data);
        }
    }, [result.data, result.dataUpdatedAt]);

    if (!result.data) return result;

    const installedPackages = zInstalledPackageMeta.array().parse(result.data);
    const isInstalled = installedPackages.some(
        (pkg) => pkg.name === packageName,
    );
    return {
        ...result,
        data: isInstalled,
    };
};
