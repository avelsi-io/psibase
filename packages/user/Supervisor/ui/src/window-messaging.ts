import { supervisorLock } from "./serialize";

export interface CallHandler {
    checkType: (param: any) => boolean;
    dispatch: (param: MessageEvent<any>) => void;
}

export const addCallHandler = (
    handlers: CallHandler[],
    checkType: (param: any) => boolean,
    dispatch: (param: MessageEvent<any>) => Promise<void> | void,
    onReceive?: (param: MessageEvent<any>) => void,
    options?: { concurrent?: boolean },
) => {
    handlers.push({
        checkType,
        dispatch: (param) => {
            onReceive?.(param);
            if (options?.concurrent) {
                void dispatch(param);
            } else {
                void supervisorLock.runExclusive(async () => {
                    await dispatch(param);
                });
            }
        },
    });
};

export const registerCallHandlers = (
    handlers: CallHandler[],
    isValidMessage: (message: MessageEvent<any>) => boolean = (_) => true,
) => {
    window.addEventListener("message", (message: MessageEvent<any>) => {
        if (!isValidMessage(message)) {
            return;
        }

        const index: number = handlers.findIndex(({ checkType }) =>
            checkType(message.data),
        );
        if (index !== -1) {
            handlers[index].dispatch(message);
        }
    });
};
