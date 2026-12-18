export class MCPError extends Error {
    code;
    status;
    details;
    constructor(code, message, opts = {}) {
        super(message);
        this.name = "MCPError";
        this.code = code;
        this.status = opts.status;
        this.details = opts.details;
    }
    toJSON() {
        return {
            error: {
                code: this.code,
                message: this.message,
                status: this.status,
                details: this.details,
            },
        };
    }
}
