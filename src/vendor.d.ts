declare module "@vernier/godirect" {
    interface Sensor {
        name?: string;
        unit?: string;
        value?: number;
        enabled?: boolean;
        setEnabled(enabled: boolean): void;
        on(event: string, callback: (sensor: Sensor) => void): void;
    }

    interface Device {
        name?: string;
        sensors: Sensor[];
        start(samplePeriodMs: number): void;
        stop(): void;
    }

    const godirect: {
        selectDevice(bluetooth?: boolean): Promise<Device>;
    };

    export default godirect;
}
