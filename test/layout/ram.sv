module top(input clk, we, input [10:0] addr, input [7:0] d, output [7:0] q);
    reg [7:0] mem [0:2047];
    always @(posedge clk)
        if (we) mem[addr] <= d;
    assign q = mem[addr];
endmodule
