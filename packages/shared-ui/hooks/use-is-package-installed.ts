import { useEffect } from "react";

import { readCached, writeCached } from "@shared/lib/local-cache";
import { packages, usePluginFunctionQuery } from "@shared/lib/plugins";
import { zInstalledPackageMeta } from "@shared/lib/schemas/installed-package";

type Options = {
    enabled?: boolean;
};

const INSTALLED_PACKAGES_CACHE_KEY = "installedPackages";

export const useIsPackageInstalled = (
    packageName: string,
    { enabled }: Options = { enabled: true },
) => {
    const result = usePluginFunctionQuery(
        packages.queries.getInstalledPackages,
        [],
        {
            enabled,
            initialData: () => {
                const cached = readCached<unknown>(
                    INSTALLED_PACKAGES_CACHE_KEY,
                );
                const parsed = zInstalledPackageMeta.array().safeParse(cached);
                return parsed.success ? parsed.data : undefined;
            },
            initialDataUpdatedAt: 0,
        },
    );

    useEffect(() => {
        if (result.data && result.dataUpdatedAt > 0) {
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
