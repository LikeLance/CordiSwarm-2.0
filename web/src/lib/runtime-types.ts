export interface RegisteredCapability {
  name: string;
  def: { service: string; methods: string[] };
}

export interface RuntimeStatus {
  version?: string;
  port?: number;
  mounted?: string[];
  registered?: RegisteredCapability[];
  swarmReady?: boolean;
}
