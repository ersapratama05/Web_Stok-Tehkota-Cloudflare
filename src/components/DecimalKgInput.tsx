import React, { useEffect, useState } from 'react';
import { parseDecimalInput } from '../utils/rekapValidation';

interface DecimalKgInputProps {
  value: number;
  onChangeValue: (val: number) => void;
  placeholder?: string;
  className?: string;
}

/**
 * Input angka KG ramah keyboard HP Indonesia:
 * - Mendukung koma (2,5) maupun titik (2.5) tanpa hilang/berubah menjadi 0
 * - Mengabaikan scroll roda mouse agar angka tidak berubah tidak sengaja
 */
export const DecimalKgInput: React.FC<DecimalKgInputProps> = ({
  value,
  onChangeValue,
  placeholder = '0',
  className = '',
}) => {
  const [text, setText] = useState<string>(() => (value === 0 ? '' : String(value)));
  const [isFocused, setIsFocused] = useState(false);

  useEffect(() => {
    if (!isFocused) {
      setText(value === 0 ? '' : String(value));
    }
  }, [value, isFocused]);

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const raw = e.target.value;
    // Izinkan hanya digit dan maksimal satu pemisah desimal (titik atau koma)
    if (!/^[0-9]*[.,]?[0-9]*$/.test(raw)) {
      return;
    }
    setText(raw);
    if (raw === '') {
      onChangeValue(0);
      return;
    }
    if (raw.endsWith(',') || raw.endsWith('.')) {
      const partial = parseDecimalInput(raw.slice(0, -1));
      onChangeValue(partial);
      return;
    }
    onChangeValue(parseDecimalInput(raw));
  };

  const handleBlur = () => {
    setIsFocused(false);
    const parsed = parseDecimalInput(text);
    onChangeValue(parsed);
    setText(parsed === 0 ? '' : String(parsed));
  };

  return (
    <input
      type="text"
      inputMode="decimal"
      value={text}
      onFocus={() => {
        setIsFocused(true);
        if (value === 0 && text === '') {
          setText('');
        }
      }}
      onChange={handleChange}
      onBlur={handleBlur}
      placeholder={placeholder}
      className={className}
    />
  );
};
